import { grantBrowserPermissionTargets, type BrowserPermissionTarget, createBrowserPermissionConfig, migrateBrowserPermissionConfig, emptyBrowserSiteRule, isBrowserDefaultDecision, isExactBrowserPermissionOrigin, parseBrowserPermissionConfig, type BrowserPermissionConfig, type BrowserSiteRule } from '@/core/permissions/browserPermissionConfig';
import type { BrowserDefaultDecision, BrowserPermissionResource, BrowserSiteOverride } from '@/core/permissions/browserPermissionDefaults';
import type { ComposerEnterBehavior } from '@/components/chat/composerKeys';
import type { PendingMemoryAudit } from '@/core/memdir/types';
import type { ExtensionSource } from '@/components/toolbox/extensionSource';
import { create } from 'zustand';
import { persist, createJSONStorage, type StateStorage } from 'zustand/middleware';
import { invoke } from '@tauri-apps/api/core';
import type { LLMProvider, ApiFormat, CustomService } from '../types';
import type { ProviderInstance, ActiveModel, AuxiliaryServices, ModelInfo, ManagedProviderInput, ImageGenBackend, ImageGenerationSettings } from '../types/provider';
import { deriveUiCaps, resolveModelVisionUpdate } from '../core/llm/modelCapabilities';
import { borrowedImageBackend, defaultImageBackend } from '../core/llm/imageGen/backendChoice';
import { resolveImageVendor } from '../core/llm/imageGen/vendorResolve';
import type { PermissionMode } from '../core/permissions/permissionMode';
import {
  DEFAULT_BROWSER_OPERATION_POLICY,
  normalizeBrowserOperationPolicy,
  normalizeBrowserSiteGrantScopes,
  type BrowserOperationPolicy,
  type BrowserSiteGrantScopes,
  type BrowserSiteVerdicts,
} from '../core/permissions/browserToolPolicy';
import type { CapabilitySetupTarget } from '../core/capabilityPlugins/types';
import {
  BROWSER_CONFIG_FIELDS,
  INITIAL_BROWSER_CONFIG_REVISIONS,
  browserConfigWasStored,
  browserConfigCompanionsOf,
  mergeBrowserConfigForWrite,
  nextBrowserConfigRevision,
  parsePersistedSettings,
  readBrowserConfigRevisions,
  type BrowserConfigField,
  type BrowserConfigRevisions,
} from './browserConfigPersistence';
import { browserSaveStatus, useBrowserSaveStatusStore } from './browserSaveStatus';
import { hasElectronCommandHost } from '../utils/electronHost';
import type { WebSearchProviderType } from '../core/search/providers';
import { setLanguage, initLanguage, type LanguageSetting } from '@/i18n';
import type { UpdateDownloadProgress, UpdateInfo } from '@/core/updates/types';
import {
  SECRET_KEYS,
  getSecret,
  setSecret,
  writeSecretOrDelete,
  deleteSecret,
  listFailedSecrets,
  listSecrets,
} from '@/utils/secretStore';
// Relocated to a pure module so the sidecar bundle (and anything else that
// needs zero store-graph coupling) can import them directly — see
// settingsSelectors.ts's module doc. Re-exported below unchanged.
import { getActiveProvider, getActiveApiKey, resolveAgentModel, getEffectiveModel, providerRequiresApiKey, providerHasCredentials } from '../utils/settingsSelectors';
export { getActiveProvider, getActiveApiKey, resolveAgentModel, getEffectiveModel, providerRequiresApiKey };
// PROVIDER_CONFIGS is a plain static object literal (not store-derived) —
// relocated to providerConfigs.ts for the same bundle-graph reason. See that
// file's module doc. Re-exported below unchanged.
import { PROVIDER_CONFIGS } from '../utils/providerConfigs';
export { PROVIDER_CONFIGS };

/**
 * Fire-and-forget helper for secret-store side effects. A failure after a
 * healthy bootstrap re-enables the plaintext persistence safety net and
 * immediately re-persists current settings, preventing a newly edited key
 * from disappearing after restart.
 */
function fafSecret(promise: Promise<void>, label: string): void {
  promise.catch((err) => {
    persistApiKeyPlaintextFallback = true;
    // Zustand persist observes setState. Clone the secret-bearing branches so
    // the current in-memory values are written with fallback mode enabled.
    useSettingsStore.setState((state) => ({
      providers: [...state.providers],
      auxiliaryServices: { ...state.auxiliaryServices },
      imageGeneration: {
        ...state.imageGeneration,
        backends: [...state.imageGeneration.backends],
      },
    }));
    console.warn(`[secrets] ${label} failed:`, err);
  });
}

/**
 * Fire-and-forget secret write that also clears the key's decrypt-failed
 * marker once the write round-trips. Without this, `failedSecretKeys` (set
 * once by `bootstrapSecrets` at launch) kept the "re-enter your key" banner
 * up for the whole session even after the user successfully re-entered the
 * key — making the fix look like it didn't take until the next restart.
 */
function fafSecretWrite(key: string, promise: Promise<void>, label: string): void {
  fafSecret(
    promise
      .then(() => {
        const { failedSecretKeys, secretWriteFailedKeys } = useSettingsStore.getState();
        if (failedSecretKeys.includes(key) || secretWriteFailedKeys.includes(key)) {
          useSettingsStore.setState({
            failedSecretKeys: failedSecretKeys.filter((k) => k !== key),
            secretWriteFailedKeys: secretWriteFailedKeys.filter((k) => k !== key),
          });
        }
      })
      .catch((err) => {
        // Surface the failure on the affected card (the value still works via
        // the plaintext fallback), then rethrow so fafSecret keeps its
        // fallback-flipping and logging behavior.
        const { secretWriteFailedKeys } = useSettingsStore.getState();
        if (!secretWriteFailedKeys.includes(key)) {
          useSettingsStore.setState({ secretWriteFailedKeys: [...secretWriteFailedKeys, key] });
        }
        throw err;
      }),
    label,
  );
}

function syncComputerUseGate(enabled: boolean): void {
  if (!hasElectronCommandHost()) return;
  void invoke('computer_use_set_enabled', { enabled }).catch((err) => {
    console.warn('[settingsStore] Failed to sync Computer Use gate:', err);
  });
}

/**
 * Module-level gate controlling whether `partialize` strips apiKey fields
 * before writing to localStorage. Starts `true` (safe default: persist
 * plaintext as Phase 2 did) and flips to `false` only after
 * `bootstrapSecrets` has fully confirmed that every in-memory apiKey is
 * also present in the encrypted store — either because we read it from
 * there, or because we just backfilled it.
 *
 * This means: a user with a broken secret store (Tauri IPC down, macOS
 * file corruption, etc.) will keep seeing plaintext in localStorage and
 * will not lose their keys. Once the store is healthy again on a later
 * launch, the flag flips and subsequent saves strip the plaintext.
 */
let persistApiKeyPlaintextFallback = true;

// ============================================================
// Static Provider Registry (used for defaults, guides, initialization)
// PROVIDER_CONFIGS itself now lives in ../utils/providerConfigs.ts (see
// import + re-export above); this section keeps the *derived* helpers.
// ============================================================

/** Returns the list of builtin provider IDs */
export function getAvailableProviders(): LLMProvider[] {
  return Object.keys(PROVIDER_CONFIGS) as LLMProvider[];
}

/** Derive available models for a provider ID (from static config) */
export const AVAILABLE_MODELS = Object.fromEntries(
  Object.entries(PROVIDER_CONFIGS).map(([k, v]) => [k, v.models])
) as Record<LLMProvider, { id: string; label: string }[]>;

// ============================================================
// Default providers from static config
// ============================================================

function createDefaultProviders(): ProviderInstance[] {
  // Exclude 'local' and 'custom' — they are only created via AddProviderModal
  const builtinIds = Object.keys(PROVIDER_CONFIGS).filter(
    id => id !== 'local' && id !== 'custom'
  ) as LLMProvider[];

  return builtinIds.map((id, index) => ({
    id,
    source: 'builtin' as const,
    name: PROVIDER_CONFIGS[id].name,
    enabled: false, // default: all providers disabled; user must configure one
    apiFormat: PROVIDER_CONFIGS[id].format,
    baseUrl: PROVIDER_CONFIGS[id].baseUrl,
    apiKey: '',
    models: PROVIDER_CONFIGS[id].models.map(m => ({ id: m.id, label: m.label, capabilities: deriveUiCaps(m.id) })),
    capabilities: PROVIDER_CONFIGS[id].capabilities,
    status: 'unchecked' as const,
    sortOrder: index,
  }));
}

// ============================================================
// View mode types
// ============================================================

export type ViewMode = 'chat' | 'automation' | 'extensions' | 'settings' | 'todos' | 'inbox' | 'team' | 'app-page';

export type AutomationTab = 'schedule' | 'trigger';
export type SystemSettingsTab = 'account' | 'general' | 'capabilities' | 'ai-services' | 'sandbox' | 'im-channels' | 'cloud' | 'pet' | 'personal-memory' | 'soul' | 'diagnostic' | 'usage' | 'about' | 'author' | 'feedback' | 'enterprise' | 'labs' | 'voice-input';
/** Tabs of the Extensions view (插件 / 技能 / 连接器). Agents live in the Team view, not here. */
export type ExtensionsTab = 'plugins' | 'skills' | 'mcp';

/** A fresh, empty per-tab search map — a factory, so no two states share one object. */
function emptyExtensionsSearchQueries(): Record<ExtensionsTab, string> {
  return { plugins: '', skills: '', mcp: '' };
}
/** Tabs of the 团队 view. 队员 (agents) live here, not in Extensions. */
export type TeamTab = 'members' | 'teams';
export type { CapabilitySetupTarget } from '../core/capabilityPlugins/types';

// ============================================================
// State & Actions interfaces
// ============================================================

export interface SettingsState {
  // ── Provider & Model (V2) ──
  providers: ProviderInstance[];
  activeModel: ActiveModel;
  recentModels: ActiveModel[];
  favoriteModels: ActiveModel[];
  auxiliaryServices: AuxiliaryServices;
  /** Independent image-generation configuration (design doc §3.1, "C-a") —
   *  a user-managed list of backends (own URL/key/model/vendor) that
   *  `generate_image` picks from, decoupled from chat providers. */
  imageGeneration: ImageGenerationSettings;
  /**
   * Marker set by the v41 migration when it creates a backend from the legacy
   * `auxiliaryServices.imageGen` form: the id of the migrated backend, so
   * `bootstrapSecrets` can bridge its apiKey from the old `aux:imageGen`
   * encrypted secret (the plaintext in the persisted blob may already be
   * stripped by the time migrate runs). PERSISTED (in partialize) and cleared
   * only once the bridge's `setSecret` round-trips cleanly (`backfillOk`), so a
   * first-launch crash / secret-IPC failure retries on the next launch instead
   * of orphaning the key forever (the legacy `aux:imageGen` secret is left in
   * place until the bridge succeeds, so the retry can still read it).
   */
  pendingImageGenSecretBridge?: string;

  // ── General settings (unchanged) ──
  theme: 'dark' | 'light' | 'system';
  showSettings: boolean;
  sidebarCollapsed: boolean;
  rightPanelCollapsed: boolean;
  agentMaxTurns?: number; // undefined = 用默认上界 (resolveMaxTurns: DEFAULT_MAX_TURNS); <=0 = 不限制(显式 opt-in)
  maxOutputTokens: number;
  contextWindowSize: number;
  language: LanguageSetting;
  /** Labs (experimental features) opt-in map, keyed by LabsExperiment.id.
   *  Absent id → registry default. See src/core/labs. */
  labs: Record<string, boolean>;
  activeSystemTab: SystemSettingsTab;
  activeAutomationTab: AutomationTab;
  activeExtensionsTab: ExtensionsTab;
  /**
   * The Extensions header search box, remembered **per tab**. Typing in 插件
   * and stepping over to 技能 used to clear the box (a single shared string,
   * reset on every tab/source change); each tab now keeps its own words, the
   * way VS Code's extension views and the Chrome Web Store do, so coming back
   * resumes where the user left off.
   *
   * Session-scoped: not persisted (deliberately absent from `partialize`) and
   * reset on rehydrate, so a fresh launch always opens on an unfiltered list.
   *  Do NOT add to partialize. */
  extensionsSearchQueries: Record<ExtensionsTab, string>;
  /** Which half of the landing tab (市场 | 我的) a deep link is aiming at, when
   *  it knows — `openExtensions('skills', 'mine')` for a jump to a skill the
   *  user authored, which the 市场 panel structurally cannot list. The
   *  Extensions view seeds that tab's source from it once and then clears it,
   *  so it can never hijack a later open. Ephemeral, one-shot.
   *  Do NOT add to partialize. */
  pendingExtensionsSource: ExtensionSource | null;
  installingItem: string | null;
  viewMode: ViewMode;
  /** System settings render as an overlay dialog on top of the current view,
   *  decoupled from viewMode. Ephemeral — not persisted. */
  systemSettingsOpen: boolean;
  /** Centered personal/enterprise account entry dialog. Ephemeral. */
  accountLoginOpen: boolean;
  /** Ephemeral deep link used when an in-flight task needs user setup. */
  capabilitySetupTarget: CapabilitySetupTarget | null;
  disabledSkills: string[];
  disabledAgents: string[];
  sandboxEnabled: boolean;
  networkIsolationEnabled: boolean;
  networkWhitelist: string[];
  allowPrivateNetworks: boolean;
  closeAction: 'ask' | 'minimize' | 'quit';
  /**
   * What a bare Enter does in the chat composer.
   *  - 'enter'   — Enter sends; Shift/Alt+Enter insert a newline (default,
   *                and what the app has always done).
   *  - 'newline' — Enter inserts a newline; ⌘/Ctrl+Enter sends. Added for
   *                users whose IME swallows Shift+Enter (common with Chinese
   *                IMEs on Windows, where Shift toggles 中/英).
   */
  composerEnterBehavior: ComposerEnterBehavior;
  updateInfo: UpdateInfo | null;
  updateChecking: boolean;
  lastUpdateCheck: number;
  updateDownloadProgress: UpdateDownloadProgress | null;
  updateInstalling: boolean;
  updateRestarting: boolean;
  updateRestartError: string | null;
  updateDownloadError: string | null;
  /** Whether this install's updater is unavailable (non-official package, or
   *  dev shell without a feed) — learned from the update check's disabled
   *  marker; `null` until a check has answered. Session-only.
   *  Do NOT add to partialize. */
  updaterUnsupported: boolean | null;
  userNickname: string;
  userAvatar: string;
  guideShown: boolean;
  /** Ephemeral — not persisted. Whether the getting-started guide modal is open.
   *  Lifted to the store so it can be reopened from Settings › About.
   *  Do NOT add to partialize. */
  guideOpen: boolean;
  behaviorSensorEnabled: boolean;
  /** User opted out of anonymous usage/error reporting. Personal mode had no
   *  way to turn reporting off; enterprise deployments already honour the
   *  server-side telemetryEnabled flag. */
  telemetryOptOut: boolean;
  computerUseEnabled: boolean;
  /**
   * Per-origin browser-automation verdicts, keyed by exact origin
   * (scheme://host[:port], no wildcards). Mirrors the shape competitors
   * converge on: `denied` beats `allowed` beats absent-(ask-every-time).
   * Written from the browser confirmation dialog's "always allow this site"
   * action; revocable from Settings › Capabilities.
   *
   * The type is BRANDED (`BrowserSiteVerdicts`) so that `setBrowserSitePermission`
   * / `removeBrowserSitePermission` are the only things that can produce one:
   * `setState({ browserSitePermissions: { ... } })` from anywhere else does not
   * typecheck. See `BROWSER_SITE_VERDICTS_BRAND` and
   * `src/__tests__/browserSiteGrantWriters.test.ts`, its runtime counterpart.
   */
  browserPermissionConfigV2: BrowserPermissionConfig;
  browserSitePermissions: BrowserSiteVerdicts;
  /**
   * Which of those `'allowed'` verdicts were minted through the MERGED prompt
   * that a page's embedded regions get — and, since v51, WHERE.
   *
   * A page decides what it embeds and in what order, so the regions a merged
   * "always allow this site and its N embedded regions" click covers are
   * chosen by the page, not by the user. What the user read was "the page I am
   * on also contains regions from X", and what they agreed to was letting Abu
   * work on those regions HERE — not "go to X whenever you like". So the grant
   * is SCOPED to the page it was given on, and is not a standing grant for
   * visiting that site directly or for meeting it inside some other page.
   *
   * The scope is the whole of the qualification: WHO IS WATCHING does not
   * enter into it (2026-09-07 ruling). Until v51 this map held a bare `true`
   * and `getSiteVerdict` withheld the grant from unattended runs only — the
   * right instinct expressed on the one axis the ruling forbids. See
   * {@link BrowserSiteGrantScopes} for the two shapes and
   * `viaEmbedScopeCovers` for the single reader of both.
   *
   * Kept as a sibling map rather than a richer verdict value so
   * `getSiteVerdict`'s two-value precedence — the thing every gate path reads
   * — stays exactly what it was. The two cannot drift because every write goes
   * through `setBrowserSitePermission` / `removeBrowserSitePermission`, and
   * `browserSiteGrantWriters.test.ts` pins that the writers can be enumerated.
   * Any later write of the same origin without `viaEmbedPage` (Settings ›
   * 网站授权, or a dialog on the page itself) CLEARS the scope: that write is
   * the direct authorization the scope was recording the absence of.
   */
  browserSiteGrantViaEmbed: BrowserSiteGrantScopes;
  /**
   * Operation-class three-state policy: one allow/deny/ask row per operation
   * class (read-only / interactive / scripting). Consumed by
   * `decideBrowserOperation` in `browserToolPolicy.ts`.
   *
   * ONE row per class, not one per run mode: the 2026-09-04 ruling
   * («不应该分在不在场，只要得到了用户允许，都能做») collapsed the original
   * attended/unattended columns into a single setting that both execution
   * contexts read. The v47 migration keeps the attended column's values —
   * see `normalizeBrowserOperationPolicy`, which accepts either shape.
   */
  browserOperationPolicy: BrowserOperationPolicy;
  /**
   * Global master switch: unattended runs (scheduled tasks, triggers, IM)
   * may use the browser at all only when this is true. Defaults to false —
   * fail-safe: adding this field must not silently grant scheduled tasks
   * browser access they did not have before this batch shipped.
   */
  allowUnattendedBrowser: boolean;
  /** IM channel security settings. */
  imChannel: {
    /**
     * Opt-in only. When true, an IM plugin that needs LAN callbacks may ask
     * the trigger server to listen on 0.0.0.0 instead of loopback. Installing
     * such a plugin must not widen the listener by itself: the callback
     * endpoint accepts inbound messages, so exposing it to the network is the
     * user's decision, not a side effect of a plugin install.
     *
     * Takes effect on the next full restart — the trigger server binds once,
     * at startup.
     */
    allowLanWebhook: boolean;
  };
  /**
   * One monotonic counter per browser authorization field, so a write from a
   * second window keeps whichever side of each field is newer instead of
   * overwriting the lot (S18). Not a user setting — see
   * `browserConfigPersistence.ts` for why it exists and why it is a counter
   * rather than a timestamp.
   */
  browserConfigRevisions: BrowserConfigRevisions;
  preventSleep: boolean;
  allowSkillCommands: boolean;
  soulInitialized: boolean;
  skillRegistry: string;
  permissionMode: PermissionMode;

  /**
   * Soul (persona) settings. Currently holds `proactivity` which controls
   * how aggressively the agent consumes/creates skills (see
   * `src/core/agent/prompts/skillsGuidance.ts`). No UI yet — defaults to
   * 'companion'; power users edit settings JSON directly until Module H's
   * Preset UI ships.
   */
  soul: {
    proactivity: 'shy' | 'companion' | 'butler';
    /**
     * True once the user has seen the first-time drafts onboarding flow and
     * picked a proactivity preset. Flips false → true on first confirm.
     */
    draftsOnboardingShown: boolean;
  };

  /**
   * Content safety scanner settings (see `src/core/safety/contentGuard.ts`).
   *
   * Intentionally **no Settings UI** — these are an escape hatch for power
   * users debugging false positives. Edit via `~/Library/Application
   * Support/com.abu.app/abu-settings` directly.
   */
  safety: {
    /** Kill switch — off skips scan entirely (default: true). */
    enableContentGuard: boolean;
    /**
     * Pattern IDs to skip during scan. Useful when a legitimate skill
     * content trips a false positive. Empty by default.
     */
    bypass: string[];
  };

  /**
   * Secret-store keys (e.g. `provider:claude`, `aux:webSearch`) that failed
   * to decrypt at app start. Ephemeral — never persisted — repopulated each
   * launch by `bootstrapSecrets`. The AI-services UI reads this to show a
   * "please re-enter" hint on affected provider cards.
   */
  failedSecretKeys: string[];

  /**
   * Secret-store keys whose most recent write (or delete) FAILED — e.g. the
   * OS keychain / safeStorage is broken so the key could not be encrypted.
   * The value still works this session and is kept in localStorage via the
   * plaintext fallback, but the user should know it isn't stored securely.
   * Ephemeral — never persisted; cleared per key once a later write succeeds.
   */
  secretWriteFailedKeys: string[];

  /** Complete only after all selected memories have been handled. */
  hasRunSensitiveAudit_v015: boolean;
  pendingMemoryAudit: PendingMemoryAudit[];
  /** Ephemeral — not persisted. Set by the memory settings panel to kick off the audit.
   *  Do NOT add to partialize. */
  shouldRunMemoryAudit: boolean;
  /**
   * True once the user has dismissed the first-launch disclaimer banner.
   * Flips false → true on first dismiss. Persisted so the banner never
   * shows again after the user has acknowledged it.
   */
  hasAcknowledgedDisclaimer: boolean;

  /**
   * Agent 自主度默认档位（待办分配给 Agent 时使用）：
   * - suggest: 仅建议
   * - plan_confirm: 计划确认
   * - execute_review: 执行+审阅（默认）
   * - autonomous: 全自动
   */
  defaultAgentAutonomy: 'suggest' | 'plan_confirm' | 'execute_review' | 'autonomous';
  petPosition: { x: number; y: number } | null;
  dndMode: boolean;
  /** Whether the desktop pet window should be open. Persisted so it's restored on next launch (mirrors last session's state). */
  petOpen: boolean;
}

interface SettingsActions {
  // ── Provider management (V2) ──
  addProvider: (config: Omit<ProviderInstance, 'id' | 'status' | 'sortOrder'>) => string;
  updateProvider: (id: string, patch: Partial<ProviderInstance>) => void;
  removeProvider: (id: string) => void;
  toggleProvider: (id: string) => void;
  reorderProviders: (ids: string[]) => void;
  setProviderStatus: (id: string, status: ProviderInstance['status'], message?: string, latency?: number) => void;

  // ── Managed providers ──
  // Registered at runtime by an external system, never edited by the user.
  upsertManagedProvider: (input: ManagedProviderInput) => void;
  removeManagedProvider: (id: string) => void;
  /** Call once the external system has had its chance to register; runs the
   *  missing-provider rule that rehydration skipped. */
  markManagedProvidersReady: () => void;

  // ── Model selection (V2) ──
  selectModel: (providerId: string, modelId: string) => void;
  toggleFavorite: (providerId: string, modelId: string) => void;

  // ── Provider model management ──
  addModelToProvider: (providerId: string, model: ModelInfo) => void;
  removeModelFromProvider: (providerId: string, modelId: string) => void;
  setProviderModels: (providerId: string, models: ModelInfo[]) => void;

  // ── Auxiliary services ──
  setAuxiliaryWebSearch: (config: AuxiliaryServices['webSearch']) => void;
  /** Forgets the legacy image-generation service; its secret is deleted by the caller. */
  clearAuxiliaryImageGen: () => void;

  // ── Image-generation backends (V2, "C-a") ──
  /** Adds a backend, auto-selecting it as default when it's the first one. Returns its id. */
  addImageGenBackend: (config: Omit<ImageGenBackend, 'id'>) => string;
  updateImageGenBackend: (id: string, patch: Partial<Omit<ImageGenBackend, 'id'>>) => void;
  /** Removes a backend; if it was the default, falls back to the next remaining backend (if any). */
  removeImageGenBackend: (id: string) => void;
  setImageGenWatermark: (on: boolean) => void;
  setDefaultImageBackend: (id: string | undefined) => void;

  // ── General settings actions (unchanged) ──
  setTheme: (theme: 'dark' | 'light' | 'system') => void;
  toggleSettings: () => void;
  toggleSidebar: () => void;
  toggleRightPanel: () => void;
  setRightPanelCollapsed: (collapsed: boolean) => void;
  setAgentMaxTurns: (n: number | undefined) => void;
  setMaxOutputTokens: (tokens: number) => void;
  setContextWindowSize: (size: number) => void;
  setLanguage: (lang: LanguageSetting) => void;
  openSystemSettings: (tab?: SystemSettingsTab) => void;
  requestCapabilitySetup: (target: CapabilitySetupTarget) => void;
  clearCapabilitySetupTarget: () => void;
  closeSystemSettings: () => void;
  openAccountLogin: () => void;
  closeAccountLogin: () => void;
  setActiveSystemTab: (tab: SystemSettingsTab) => void;
  /** Toggle a Labs (experimental features) flag. Takes effect immediately. */
  setLabsFlag: (id: string, enabled: boolean) => void;
  openAutomation: (tab?: AutomationTab) => void;
  closeAutomation: () => void;
  setActiveAutomationTab: (tab: AutomationTab) => void;
  /** Open the Extensions view. `source` names the half of `tab` to land on —
   *  omit it to land on 「市场」, the default for every tab. */
  openExtensions: (tab?: ExtensionsTab, source?: ExtensionSource) => void;
  closeExtensions: () => void;
  /** Spend the one-shot `pendingExtensionsSource` once the view has applied it. */
  clearPendingExtensionsSource: () => void;
  setActiveExtensionsTab: (tab: ExtensionsTab) => void;
  /** Set one tab's remembered query; the other tabs keep theirs. */
  setExtensionsSearchQuery: (tab: ExtensionsTab, query: string) => void;
  activeTeamTab: TeamTab;
  openTeam: (tab?: TeamTab) => void;
  closeTeam: () => void;
  setActiveTeamTab: (tab: TeamTab) => void;
  setInstallingItem: (itemId: string | null) => void;
  setViewMode: (mode: ViewMode) => void;
  toggleSkillEnabled: (skillName: string) => void;
  toggleAgentEnabled: (agentName: string) => void;
  setSandboxEnabled: (enabled: boolean) => void;
  setNetworkIsolationEnabled: (enabled: boolean) => void;
  setNetworkWhitelist: (whitelist: string[]) => void;
  setAllowPrivateNetworks: (allow: boolean) => void;
  setCloseAction: (action: 'ask' | 'minimize' | 'quit') => void;
  setComposerEnterBehavior: (behavior: ComposerEnterBehavior) => void;
  setUpdateInfo: (info: UpdateInfo | null) => void;
  setUpdateChecking: (checking: boolean) => void;
  setLastUpdateCheck: (time: number) => void;
  setUpdateDownloadProgress: (progress: UpdateDownloadProgress | null) => void;
  setUpdateInstalling: (installing: boolean) => void;
  setUpdateRestartState: (restarting: boolean, error: string | null) => void;
  setUpdateDownloadError: (error: string | null) => void;
  setUpdaterUnsupported: (unsupported: boolean) => void;
  setUserNickname: (nickname: string) => void;
  setUserAvatar: (avatar: string) => void;
  setGuideShown: (shown: boolean) => void;
  openGuide: () => void;
  closeGuide: () => void;
  setBehaviorSensorEnabled: (enabled: boolean) => void;
  setTelemetryOptOut: (optOut: boolean) => void;
  setComputerUseEnabled: (enabled: boolean) => void;
  grantBrowserPermissionTargets: (resource: BrowserPermissionResource, targets: readonly BrowserPermissionTarget[], shouldApply: () => boolean) => Promise<boolean>;
  setBrowserPermissionDefault: (resource: BrowserPermissionResource, decision: BrowserDefaultDecision) => Promise<boolean>;
  setBrowserSiteResourcePermission: (origin: string, resource: BrowserPermissionResource, decision: BrowserSiteOverride, shouldApply?: () => boolean, embeddedIn?: string) => Promise<boolean>;
  setBrowserEmbeddedRule: (topOrigin: string, origin: string, rule: Omit<BrowserSiteRule, 'blocked'> | null, expected: Omit<BrowserSiteRule, 'blocked'> | null, shouldApply?: () => boolean) => Promise<'saved' | 'conflict' | 'failed'>;
  setBrowserSiteBlocked: (origin: string, blocked: boolean) => Promise<boolean>;
  setBrowserSiteRule: (origin: string, nextRule: BrowserSiteRule, expectedRule: BrowserSiteRule | null, shouldApply?: () => boolean) => Promise<'saved' | 'conflict' | 'failed'>;
  removeBrowserSiteRule: (origin: string, expectedRule: BrowserSiteRule, shouldApply?: () => boolean) => Promise<boolean>;
  setBrowserSitePermission: (
    origin: string,
    verdict: 'allowed' | 'denied',
    /**
     * The grant came from the merged embedded-region prompt, given while
     * THIS top-level page was in front of the user — see
     * `browserSiteGrantViaEmbed`. Omitted everywhere a user authorized the
     * origin directly, which is what CLEARS an existing scope.
     */
    options?: { viaEmbedPage?: string },
  ) => void;
  removeBrowserSitePermission: (origin: string) => void;
  /** Set one operation-class row of `browserOperationPolicy`. */
  setBrowserOperationState: (
    opClass: keyof BrowserOperationPolicy,
    verdict: BrowserOperationPolicy['readOnly'],
  ) => void;
  setAllowUnattendedBrowser: (allow: boolean) => void;
  setIMAllowLanWebhook: (allow: boolean) => void;
  /** Write the last CONFIRMED value of one browser field back into memory —
   *  after a failed save, or after another window turned out to hold a newer
   *  one. See `installBrowserConfigSaveReporting`. */
  restoreBrowserConfigField: (
    field: BrowserConfigField,
    value: unknown,
    revision: number,
    /**
     * The values that qualify `value` and have no revision of their own — see
     * `BROWSER_CONFIG_COMPANION_FIELDS`. Restored WITH it, because a mark left
     * behind while its grant is replaced is a grant that reads wider than what
     * is stored.
     */
    companions?: Record<string, unknown>,
  ) => void;
  /** Try the failed write again, with the value it was trying to store. */
  retryBrowserConfigSave: (field: BrowserConfigField) => void;
  /** Discard a failed write so a later generic Retry cannot restore an edit
   *  the user explicitly abandoned. Does not write settings. */
  discardFailedBrowserConfigSave: (field: BrowserConfigField) => void;
  setPreventSleep: (enabled: boolean) => void;
  setSoulInitialized: (initialized: boolean) => void;
  setProactivity: (level: 'shy' | 'companion' | 'butler') => void;
  setDraftsOnboardingShown: (shown: boolean) => void;
  saveMemoryAudit: (pending: PendingMemoryAudit[]) => void;
  setShouldRunMemoryAudit: (run: boolean) => void;
  setHasAcknowledgedDisclaimer: (v: boolean) => void;
  setDefaultAgentAutonomy: (mode: 'suggest' | 'plan_confirm' | 'execute_review' | 'autonomous') => void;
  openTodos: () => void;
  openInbox: () => void;
  /**
   * Toggle the contentGuard safety scanner globally. When off, agent-
   * initiated writes (memory + skill drafts) skip the 120-pattern scan.
   * Intended as an escape hatch for power users debugging false positives.
   */
  setContentGuardEnabled: (enabled: boolean) => void;
  setPermissionMode: (mode: PermissionMode) => void;

  /**
   * Wipe every stored API key — both in the encrypted store and in memory.
   * Meant as a hard reset escape hatch; also used automatically by the
   * "clear all data" flow if one is ever added. The settings snapshot is
   * otherwise preserved (provider entries, models, preferences).
   */
  clearAllStoredKeys: () => Promise<void>;
  setPetPosition: (pos: { x: number; y: number } | null) => void;
  setDndMode: (dnd: boolean) => void;
  setPetOpen: (open: boolean) => void;
}

// ============================================================
// Helper functions (backward-compatible signatures, V2 internals)
// ============================================================

/**
 * The providers whose configuration belongs to the user. Everything that
 * writes to localStorage or the secret store goes through this: a managed
 * provider's credential belongs to the system that registered it, and a second
 * copy here would go stale when that system rotates the key and would survive
 * after it withdraws the provider.
 */
function userOwnedProviders(providers: ProviderInstance[]): ProviderInstance[] {
  return providers.filter((p) => p.source !== 'managed');
}

/**
 * Reconcile activeModel after rehydration so that downstream code
 * (getActiveProvider, ChatInput, agentLoop) always sees a consistent state.
 *
 * Mutates `state` in place. Exported for unit testing — also called from
 * `onRehydrateStorage` below.
 *
 * Rules:
 * 1. Active provider missing  → switch to a usable enabled provider, falling
 *    back to any enabled provider. Skipped while `managedProvidersReady` is
 *    false: rehydration is synchronous and managed providers are registered
 *    later, so "missing" at that point only means "not registered yet".
 *    `markManagedProvidersReady()` runs this rule once registration has had
 *    its turn.
 * 2. Active provider disabled but has key (or needs none) → silently re-enable.
 * 3. Active provider disabled and unusable → switch to a usable fallback;
 *    only force-enable as a last resort so getActiveProvider() keeps resolving.
 */
export function reconcileActiveProvider(
  state: Pick<SettingsState, 'providers' | 'activeModel'>,
  options: { managedProvidersReady: boolean } = { managedProvidersReady: true },
): void {
  const activeProvider = state.providers.find(
    p => p.id === state.activeModel.providerId
  );
  if (!activeProvider) {
    if (!options.managedProvidersReady) return;
    const fallback =
      state.providers.find(
        p => p.enabled && providerHasCredentials(p)
      ) ?? state.providers.find(p => p.enabled);
    if (fallback) {
      state.activeModel = {
        providerId: fallback.id,
        modelId: fallback.models[0]?.id ?? '',
      };
    }
    return;
  }
  if (activeProvider.enabled) return;

  const isUsable = providerHasCredentials(activeProvider);
  if (isUsable) {
    activeProvider.enabled = true;
    return;
  }

  const fallback = state.providers.find(
    p =>
      p.id !== activeProvider.id &&
      p.enabled &&
      providerHasCredentials(p)
  );
  if (fallback) {
    state.activeModel = {
      providerId: fallback.id,
      modelId: fallback.models[0]?.id ?? '',
    };
    // Leave activeProvider disabled — user's intent is preserved.
  } else {
    // No usable alternative. Only re-enable if the active provider itself is
    // usable (has a key, or needs none). If it has no key,
    // leave everything disabled so the first-run banner keeps showing and guides
    // the user to configure a provider.
    if (providerHasCredentials(activeProvider)) {
      activeProvider.enabled = true;
    }
  }
}

/** Get the active provider + model in one call */
export function getActiveProviderAndModel(state: SettingsState): {
  provider: ProviderInstance;
  modelId: string;
} | null {
  const p = state.providers.find(p => p.id === state.activeModel.providerId && p.enabled);
  if (!p) return null;
  return { provider: p, modelId: state.activeModel.modelId };
}

/**
 * Resolve the backend that should service `generate_image` tool calls
 * (design doc §3.1, "C-a"). Image generation is an independent configuration
 * — its own URL/key/model/vendor — fully decoupled from chat providers, so
 * (unlike the old provider-scanning approach) this just picks from
 * `state.imageGeneration.backends`: the one matching `defaultId`, falling
 * back to the first configured backend, or `null` when none are configured.
 */
export function getDefaultImageBackend(state: SettingsState): ImageGenBackend | null {
  return defaultImageBackend(state.imageGeneration.backends, state.imageGeneration.defaultId);
}

/**
 * Resolve the backend `generate_image` should actually use — adds a
 * zero-config fallback on top of {@link getDefaultImageBackend} that
 * restores pre-refactor behavior (finding F1): a user who never configured
 * anything in Settings → Image Generation but has an OpenAI-compatible chat
 * provider active could previously still generate images (DALL-E 3) using
 * that provider's own API key. The refactor to independent
 * `imageGeneration.backends` (design doc §3.1, "C-a") dropped that fallback
 * and hard-required an explicit backend, breaking zero-config users.
 *
 * The synthesized backend mirrors the exact pre-refactor defaults: apiKey
 * borrowed from the active provider, but baseUrl/model fixed to OpenAI's own
 * endpoint (`https://api.openai.com`, `dall-e-3`) — NOT the active
 * provider's own baseUrl, since a self-hosted OpenAI-compatible gateway may
 * not proxy the Images API at all.
 */
export function getUsableImageBackend(state: SettingsState): ImageGenBackend | null {
  const explicit = getDefaultImageBackend(state);
  if (explicit) return explicit;

  const activeProvider = getActiveProvider(state);
  return borrowedImageBackend(activeProvider && { apiFormat: activeProvider.apiFormat, apiKey: getActiveApiKey(state) });
}

/** Get all models from all enabled providers (for model selector) */
export function getAllEnabledModels(state: SettingsState): Array<{
  provider: ProviderInstance;
  model: ModelInfo;
}> {
  return state.providers
    .filter(p => p.enabled)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .flatMap(p => p.models.map(m => ({ provider: p, model: m })));
}

// ============================================================
// Store
// ============================================================

export type SettingsStore = SettingsState & SettingsActions;

/**
 * The ONLY place a `BrowserSiteVerdicts` comes into existence.
 *
 * Deliberately module-private and never exported: the brand on
 * `BrowserSiteVerdicts` makes this function the single door into the field, so
 * exporting it would put the door back in the wall. Everything outside this
 * file reads the map (a branded value is assignable to the plain
 * `Record<string, 'allowed' | 'denied'>`) and writes it only through
 * `setBrowserSitePermission` / `removeBrowserSitePermission`.
 *
 * Runtime is a plain identity — the brand exists only in the type system, so
 * nothing is added to what gets persisted.
 */
function mintBrowserSiteVerdicts(
  entries: Record<string, 'allowed' | 'denied'>,
): BrowserSiteVerdicts {
  return entries as BrowserSiteVerdicts;
}

/** The key zustand persists this store under. Named once, used by the storage
 *  adapter and by the revision probe. */
const SETTINGS_STORAGE_KEY = 'abu-settings';

/**
 * `localStorage`, or nothing.
 *
 * Some environments throw on the ACCESSOR itself (a browser set to block site
 * data, a sandboxed frame), not only on the call, so the property read is
 * inside the try.
 */
function safeLocalStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

const INVALID_BROWSER_PERMISSION_CONFIG = migrateBrowserPermissionConfig(null);
let browserPermissionStorageWasPresent = false;
function permissionConfigFromStoredBlob(blob: NonNullable<ReturnType<typeof parsePersistedSettings>>): BrowserPermissionConfig {
  return parseBrowserPermissionConfig(blob.state.browserPermissionConfigV2)
    ?? migrateBrowserPermissionConfig(typeof blob.version === 'number' && blob.version < 53
      ? blob.state
      : { ...blob.state, browserPermissionConfigV2: blob.state.browserPermissionConfigV2 ?? {} });
}
/** Only a confirmed absence of storage is a fresh install. */
export function initialBrowserPermissionConfig(): BrowserPermissionConfig {
  try {
    const raw = safeLocalStorage()?.getItem(SETTINGS_STORAGE_KEY);
    if (raw === null) return createBrowserPermissionConfig();
    if (raw !== undefined) browserPermissionStorageWasPresent = true;
    const blob = parsePersistedSettings(raw ?? null);
    return blob ? permissionConfigFromStoredBlob(blob) : INVALID_BROWSER_PERMISSION_CONFIG;
  } catch { return INVALID_BROWSER_PERMISSION_CONFIG; }
}
/** A running window must observe confirmed revocations, never an optimistic grant. */
export function readConfirmedBrowserPermissionConfig(state: Readonly<SettingsState>): BrowserPermissionConfig {
  void state;
  try {
    const storage = safeLocalStorage();
    if (!storage) return INVALID_BROWSER_PERMISSION_CONFIG;
    const raw = storage.getItem(SETTINGS_STORAGE_KEY);
    if (raw === null) return browserPermissionStorageWasPresent ? INVALID_BROWSER_PERMISSION_CONFIG
      : (lastConfirmedBrowserConfig.get('browserPermissionConfigV2')?.value as BrowserPermissionConfig | undefined) ?? INVALID_BROWSER_PERMISSION_CONFIG;
    browserPermissionStorageWasPresent = true;
    const blob = parsePersistedSettings(raw);
    if (!blob) return INVALID_BROWSER_PERMISSION_CONFIG;
    return permissionConfigFromStoredBlob(blob);
  } catch { return INVALID_BROWSER_PERMISSION_CONFIG; }
}

/**
 * Browser fields edited since the last write landed. The storage adapter
 * settles exactly these, because `persist` writes the whole blob on EVERY
 * state change — reporting "saved" for a field nobody touched would put a
 * confirmation next to a control the user never used.
 */
const browserConfigWriteQueue = new Set<BrowserConfigField>();

/**
 * The last known effective value of each browser field: either produced by a
 * successful hydration (including fresh-install defaults), or read back after
 * a successful write.
 *
 * This is what a failed write rolls back to. Not the previous in-memory value:
 * that one may itself never have been stored, and rolling back to an
 * unconfirmed edit would be the same lie one step removed.
 */
const lastConfirmedBrowserConfig = new Map<
  BrowserConfigField,
  { value: unknown; revision: number; companions: Record<string, unknown> }
>();

/**
 * What a FAILED write was trying to store.
 *
 * Retry has to re-apply this, not whatever is in memory: memory was rolled back
 * to the last confirmed value the moment the write failed, so a retry built
 * from it would cheerfully re-save the setting the user was trying to change
 * away from and report success.
 */
const lastAttemptedBrowserConfig = new Map<
  BrowserConfigField,
  { value: unknown; companions: Record<string, unknown> }
>();

/**
 * True while the store is being corrected FROM the storage layer (a rollback
 * or an adoption). Those corrections are themselves writes, and without this
 * flag a storage that keeps failing would roll back, write, fail, roll back
 * forever.
 */
let repairingBrowserConfig = false;

/**
 * The storage zustand persists through: `localStorage`, plus a per-field merge
 * and a read-back confirmation for the three browser authorization fields.
 *
 * Every blob write participates in the same lock; ordinary settings must not
 * overwrite a newer browser restriction. Unreadable permission data stops the
 * write rather than falling back to an unmerged snapshot.
 */
const BROWSER_PERMISSION_LOCK = 'abu-browser-permission-config-v2';
let browserPermissionLockHeld = false;
const settingsStateStorage: StateStorage = {
  getItem: (name) => {
    const raw = safeLocalStorage()?.getItem(name) ?? null;
    if (name === SETTINGS_STORAGE_KEY && raw !== null) browserPermissionStorageWasPresent = true;
    return raw;
  },
  removeItem: (name) => { safeLocalStorage()?.removeItem(name); },
  setItem: (name, value) => {
    const storage = safeLocalStorage();
    const pending = [...browserConfigWriteQueue];
    browserConfigWriteQueue.clear();
    const performWrite = () => {

      if (!storage) {
        // No storage at all: nothing was saved, and saying so is the point.
        for (const field of pending) browserSaveStatus.settle(field, 'failed');
        if (pending.length > 0) repairBrowserConfig(pending, null);
        return;
      }

      let intended = parsePersistedSettings(value);
      let confirmedBeforeWrite: ReturnType<typeof parsePersistedSettings>;
      let adopted: BrowserConfigField[] = [];
      let toWrite = value;
      try {
        // Keep the value successfully read immediately before this attempt. A
        // cold-start process may not have completed any writes of its own yet,
        // but this disk snapshot is still the authoritative rollback target.
        const rawDisk = storage.getItem(name);
        if (rawDisk !== null) browserPermissionStorageWasPresent = true;
        if (rawDisk === null && browserPermissionStorageWasPresent) {
          for (const field of pending) browserSaveStatus.settle(field, 'failed');
          return;
        }
        const diskBeforeWrite = parsePersistedSettings(rawDisk);
        if (diskBeforeWrite && typeof diskBeforeWrite.version === 'number' && diskBeforeWrite.version < 53) {
          diskBeforeWrite.state.browserPermissionConfigV2 = migrateBrowserPermissionConfig(diskBeforeWrite.state);
        }
        if (rawDisk !== null && (!diskBeforeWrite || !parseBrowserPermissionConfig(diskBeforeWrite.state.browserPermissionConfigV2))) {
          for (const field of pending) browserSaveStatus.settle(field, 'failed');
          if (pending.length) repairBrowserConfig(pending, diskBeforeWrite);
          return;
        }
        // A blob stored at V53 or later already has the shape restore expects.
        // Older blobs must fall back to the migrated baseline recorded at
        // hydration; restoring their raw pre-migration fields would reintroduce
        // invalid or absent values after a failed save.
        confirmedBeforeWrite = diskBeforeWrite !== null && typeof diskBeforeWrite.version === 'number' && diskBeforeWrite.version >= 53
          ? diskBeforeWrite
          : null;
        if (intended !== null) {
          // A counter orders cooperative writers, not authority. An ordinary
          // blob save must keep the valid permissions read under this lock,
          // even when that copy's counter was lost or rolled back.
          const adoptPermissions = diskBeforeWrite !== null && !pending.includes('browserPermissionConfigV2');
          const permissionValueChanged = adoptPermissions
            && JSON.stringify(intended.state.browserPermissionConfigV2) !== JSON.stringify(diskBeforeWrite.state.browserPermissionConfigV2);
          if (adoptPermissions) {
            intended = { ...intended, state: { ...intended.state, browserPermissionConfigV2: diskBeforeWrite.state.browserPermissionConfigV2 } };
          }
          const merge = mergeBrowserConfigForWrite(
            intended,
            diskBeforeWrite,
          );
          intended = merge.merged;
          adopted = merge.adopted;
          if (permissionValueChanged && !adopted.includes('browserPermissionConfigV2')) adopted.push('browserPermissionConfigV2');
          toWrite = JSON.stringify(merge.merged);
        }
      } catch {
        for (const field of pending) browserSaveStatus.settle(field, 'failed');
        if (pending.length) repairBrowserConfig(pending, null);
        return;
      }

      let stored: boolean;
      try {
        storage.setItem(name, toWrite);
        // A `setItem` that returns without throwing is not evidence: a
        // quota-exceeded write can be partially applied, and some engines
        // swallow the write entirely. Read it back.
        const readback = storage.getItem(name);
        if (readback !== null) browserPermissionStorageWasPresent = true;
        stored = intended !== null && browserConfigWasStored(intended, readback);
      } catch {
        stored = false;
      }

      if (stored && intended !== null) {
        browserPermissionStorageWasPresent = true;
        const revisions = readBrowserConfigRevisions(intended.state);
        for (const field of BROWSER_CONFIG_FIELDS) {
          lastConfirmedBrowserConfig.set(field, {
            value: intended.state[field],
            revision: revisions[field],
            companions: companionValues(field, intended.state),
          });
        }
      }
      for (const field of pending) browserSaveStatus.settle(field, stored ? 'saved' : 'failed');
      if (stored) {
        // A later ordinary save of the same field supersedes its failed intent.
        // Leave other fields alone: their Retry still represents unsaved work.
        for (const field of pending) lastAttemptedBrowserConfig.delete(field);
      }
      if (!stored) {
        for (const field of pending) {
          if (intended !== null) {
            lastAttemptedBrowserConfig.set(field, {
              value: intended.state[field],
              companions: companionValues(field, intended.state),
            });
          }
        }
        if (pending.length > 0) repairBrowserConfig(pending, confirmedBeforeWrite);
      }
      if (stored && adopted.length > 0 && intended !== null) repairBrowserConfig(adopted, intended);
    };
    if (browserPermissionLockHeld) return performWrite();
    if (typeof navigator === 'undefined' || !navigator.locks) {
      for (const field of pending) browserSaveStatus.settle(field, 'failed');
      if (pending.length) repairBrowserConfig(pending, null);
      return;
    }
    // All current-version blob writes participate, including ordinary settings
    // and hydration writes. Otherwise a stale ordinary save could erase a ban.
    return navigator.locks.request(BROWSER_PERMISSION_LOCK, () => {
      browserPermissionLockHeld = true;
      try { performWrite(); } finally { browserPermissionLockHeld = false; }
    }).catch(() => {
      for (const field of pending) browserSaveStatus.settle(field, 'failed');
      if (pending.length) repairBrowserConfig(pending, null);
    });
  },
};

/**
 * Run `task` after every settings blob write already requested in this origin
 * and before any requested later. Those writes wait for the lock above, so they
 * reach localStorage after the state change that caused them; a caller whose own
 * localStorage write must come after them runs that write here.
 */
export function afterQueuedSettingsWrites<T>(task: () => T): Promise<T> {
  return navigator.locks.request(BROWSER_PERMISSION_LOCK, () => {
    browserPermissionLockHeld = true;
    try { return task(); } finally { browserPermissionLockHeld = false; }
  });
}

/** A list field as the stored settings blob holds it; null without a readable blob. */
export function storedSettingsList(field: 'disabledSkills' | 'disabledAgents'): string[] | null {
  const value = parsePersistedSettings(safeLocalStorage()?.getItem(SETTINGS_STORAGE_KEY) ?? null)?.state[field];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : null;
}

/**
 * Bring memory back in line with what is actually stored, for named fields
 * only.
 *
 * Two callers, one job. After a FAILED write the pane is showing a permission
 * that does not exist, and after an ADOPTED merge it is showing one the other
 * window replaced; both are the same lie, and both are fixed by displaying what
 * storage holds. Scoped per field on purpose: a failure while saving the
 * operation policy must not undo the site verdict that saved a moment earlier.
 */
function repairBrowserConfig(
  fields: readonly BrowserConfigField[],
  source: { state: Record<string, unknown> } | null,
): void {
  if (repairingBrowserConfig) return;
  repairingBrowserConfig = true;
  try {
    const revisions = source === null ? null : readBrowserConfigRevisions(source.state);
    for (const field of fields) {
      const confirmed = source !== null && revisions !== null
        ? {
          value: source.state[field],
          revision: revisions[field],
          companions: companionValues(field, source.state),
        }
        : lastConfirmedBrowserConfig.get(field);
      // Hydration failed before any effective baseline could be established,
      // and no later write was confirmed. Leave the status as the signal
      // rather than inventing a value after an unreadable store.
      if (confirmed === undefined) continue;
      useSettingsStore.getState()
        .restoreBrowserConfigField(field, confirmed.value, confirmed.revision, confirmed.companions);
    }
  } finally {
    repairingBrowserConfig = false;
  }
}

/**
 * The companion values a field carries, read out of a persisted state blob.
 * Absent means "this store has none", which is a value in its own right — the
 * restore below writes an empty map rather than leaving a stale one standing.
 */
function companionValues(
  field: BrowserConfigField,
  state: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const companion of browserConfigCompanionsOf(field)) out[companion] = state[companion];
  return out;
}

/** Record the effective browser configuration produced by a successful
 * hydration, after migrations and fail-safe normalization. A fresh install's
 * defaults are also its known effective baseline. Hydration errors never call
 * this helper, so an unreadable store is not presented as confirmed. */
function rememberHydratedBrowserConfig(state: SettingsStore): void {
  const revisions = readBrowserConfigRevisions(state);
  const snapshot = state as unknown as Record<string, unknown>;
  for (const field of BROWSER_CONFIG_FIELDS) {
    lastConfirmedBrowserConfig.set(field, {
      value: state[field],
      revision: revisions[field],
      companions: companionValues(field, snapshot),
    });
  }
}

type BrowserPermissionEdit = (config: BrowserPermissionConfig) => BrowserPermissionConfig | null;
let lastBrowserPermissionEdit: BrowserPermissionEdit | null = null;
/** Single-item edits start from the freshest stored configuration, so unrelated
 * changes from another window survive. This is not a whole-draft CAS API. */
async function editBrowserPermissionConfig(edit: BrowserPermissionEdit): Promise<boolean> {
  lastBrowserPermissionEdit = edit;
  browserSaveStatus.begin('browserPermissionConfigV2');
  if (typeof navigator === 'undefined' || !navigator.locks) {
    browserSaveStatus.settle('browserPermissionConfigV2', 'failed');
    return false;
  }
  try {
    return await navigator.locks.request(BROWSER_PERMISSION_LOCK, () => {
      browserPermissionLockHeld = true;
      try {
        const state = useSettingsStore.getState();
        let current = parseBrowserPermissionConfig(state.browserPermissionConfigV2);
        const rawDisk = safeLocalStorage()?.getItem(SETTINGS_STORAGE_KEY) ?? null;
        if (rawDisk !== null) browserPermissionStorageWasPresent = true;
        if (rawDisk === null && browserPermissionStorageWasPresent) {
          browserSaveStatus.settle('browserPermissionConfigV2', 'failed');
          return false;
        }
        const disk = parsePersistedSettings(rawDisk);
        if (disk && typeof disk.version === 'number' && disk.version < 53) disk.state.browserPermissionConfigV2 = migrateBrowserPermissionConfig(disk.state);
        if (rawDisk !== null && (!disk || !parseBrowserPermissionConfig(disk.state.browserPermissionConfigV2))) {
          browserSaveStatus.settle('browserPermissionConfigV2', 'failed');
          return false;
        }
        if (disk) {
          current = parseBrowserPermissionConfig(disk.state.browserPermissionConfigV2);
        }
        if (!current) { browserSaveStatus.settle('browserPermissionConfigV2', 'failed'); return false; }
        lastBrowserPermissionEdit = edit;
        const next = edit(current);
        if (!next || !parseBrowserPermissionConfig(next)) { browserSaveStatus.settle('browserPermissionConfigV2', 'failed'); return false; }
        useSettingsStore.setState({ browserPermissionConfigV2: next, ...beginBrowserFieldWrite('browserPermissionConfigV2', state.browserConfigRevisions) });
        const saved = useBrowserSaveStatusStore.getState().status.browserPermissionConfigV2 === 'saved';
        if (saved) lastBrowserPermissionEdit = null;
        return saved;
      } finally { browserPermissionLockHeld = false; }
    });
  } catch {
    browserSaveStatus.settle('browserPermissionConfigV2', 'failed');
    return false;
  }
}

/** Test-only — module-level bookkeeping shared across a test file. */
export function __resetBrowserConfigPersistenceForTests(): void {
  browserPermissionStorageWasPresent = false;
  browserConfigWriteQueue.clear();
  lastConfirmedBrowserConfig.clear();
  lastAttemptedBrowserConfig.clear();
  repairingBrowserConfig = false;
  lastBrowserPermissionEdit = null;
}

/**
 * The revision map currently on disk, read fresh.
 *
 * Bumping only the in-memory counter would leave a window that has been open a
 * while permanently behind the other one, and every edit it made would then be
 * discarded by the merge as "older news". Reading disk at the moment of the
 * edit is what makes the writer win for the field it actually touched, while
 * still losing to a newer value of a field it did not.
 */
function diskBrowserConfigRevisions(): BrowserConfigRevisions {
  try {
    const raw = safeLocalStorage()?.getItem(SETTINGS_STORAGE_KEY) ?? null;
    if (raw !== null) browserPermissionStorageWasPresent = true;
    const stored = parsePersistedSettings(raw);
    return readBrowserConfigRevisions(stored?.state);
  } catch {
    return INITIAL_BROWSER_CONFIG_REVISIONS;
  }
}

/**
 * Mark one browser field as being written and stamp it with a revision past
 * both copies. Returns the patch the setter merges into its own `set`.
 */
function beginBrowserFieldWrite(
  field: BrowserConfigField,
  current: BrowserConfigRevisions,
): { browserConfigRevisions: BrowserConfigRevisions } {
  browserSaveStatus.begin(field);
  browserConfigWriteQueue.add(field);
  return {
    browserConfigRevisions: {
      ...current,
      [field]: nextBrowserConfigRevision(field, current, diskBrowserConfigRevisions()),
    },
  };
}

const defaultProviders = createDefaultProviders();

/** Move `next` to the front of the recents list (deduped, capped at 5). */
function bumpRecentModels(recent: ActiveModel[], next: ActiveModel): ActiveModel[] {
  return [
    next,
    ...recent.filter((r) => !(r.providerId === next.providerId && r.modelId === next.modelId)),
  ].slice(0, 5);
}

/**
 * The Extensions search words for one tab — the active tab when none is named.
 *
 * A hook rather than a raw `s.extensionsSearchQueries[tab]` at each call site
 * so consumers subscribe to their own string and re-render only when it
 * changes, not on every keystroke in a sibling tab.
 */
export function useExtensionsSearchQuery(tab?: ExtensionsTab): string {
  return useSettingsStore((s) => s.extensionsSearchQueries[tab ?? s.activeExtensionsTab] ?? '');
}

let hydration = Promise.resolve();

function trackHydration(finish: (state?: SettingsStore, error?: unknown) => void) {
  let settled = () => {};
  hydration = new Promise(resolve => { settled = resolve; });
  return (state?: SettingsStore, error?: unknown) => {
    settled();
    finish(state, error);
  };
}

/**
 * Resolves when the latest hydration has ended, also when it failed
 * (`persist.hasHydrated()` tells which). Settings of an earlier version are
 * written back under the storage lock first, so their hydration ends later
 * than the creation of the store.
 */
export function settingsHydrationEnded(): Promise<void> {
  return hydration;
}

export const useSettingsStore = create<SettingsStore>()(
  persist(
    (set, get) => ({
      // ── Provider & Model defaults ──
      providers: defaultProviders,
      // Must name a model that exists in PROVIDER_CONFIGS.anthropic.models —
      // nothing downstream validates membership (reconcileActiveProvider only
      // checks the provider), so a stale id here rides every fresh install's
      // first request. Pinned by settingsStore.test.ts.
      activeModel: { providerId: 'anthropic', modelId: 'claude-sonnet-5' },
      recentModels: [],
      favoriteModels: [],
      auxiliaryServices: {},
      imageGeneration: { backends: [], watermark: true },
      pendingImageGenSecretBridge: undefined,

      // ── General settings defaults ──
      theme: 'system',
      showSettings: false,
      sidebarCollapsed: false,
      rightPanelCollapsed: false,
      maxOutputTokens: 32768,
      contextWindowSize: 200000,
      language: 'system' as LanguageSetting,
      labs: {},
      activeSystemTab: 'usage' as SystemSettingsTab,
      activeAutomationTab: 'schedule' as AutomationTab,
      activeExtensionsTab: 'plugins' as ExtensionsTab,
      extensionsSearchQueries: emptyExtensionsSearchQueries(),
      pendingExtensionsSource: null,
      installingItem: null,
      viewMode: 'chat' as ViewMode,
      activeTeamTab: 'members' as TeamTab,
      systemSettingsOpen: false,
      accountLoginOpen: false,
      capabilitySetupTarget: null,
      disabledSkills: [
        'alert-sop', 'algorithmic-art', 'brand-guidelines', 'canvas-design',
        'claude-api', 'create-agent', 'doc-coauthoring', 'docx',
        'frontend-design', 'infographic', 'internal-comms', 'pdf',
        'pptx', 'slack-gif-creator', 'theme-factory', 'web-artifacts-builder',
        'webapp-testing', 'xlsx',
      ],
      disabledAgents: [],
      sandboxEnabled: true,
      networkIsolationEnabled: false,
      networkWhitelist: [],
      allowPrivateNetworks: true,
      closeAction: 'ask' as 'ask' | 'minimize' | 'quit',
      composerEnterBehavior: 'enter' as ComposerEnterBehavior,
      updateInfo: null,
      updateChecking: false,
      lastUpdateCheck: 0,
      updateDownloadProgress: null,
      updateInstalling: false,
      updateRestarting: false,
      updateRestartError: null,
      updateDownloadError: null,
      updaterUnsupported: null,
      userNickname: '',
      userAvatar: '',
      guideShown: false,
      guideOpen: false,
      behaviorSensorEnabled: false,
      telemetryOptOut: false,
      computerUseEnabled: false,
      browserPermissionConfigV2: initialBrowserPermissionConfig(),
      browserSitePermissions: mintBrowserSiteVerdicts({}),
      browserSiteGrantViaEmbed: {} as BrowserSiteGrantScopes,
      browserOperationPolicy: DEFAULT_BROWSER_OPERATION_POLICY,
      allowUnattendedBrowser: false,
      imChannel: { allowLanWebhook: false },
      browserConfigRevisions: INITIAL_BROWSER_CONFIG_REVISIONS,
      preventSleep: false,
      allowSkillCommands: true,
      soulInitialized: false,
      skillRegistry: '',
      permissionMode: 'standard' as PermissionMode,
      soul: {
        proactivity: 'companion',
        draftsOnboardingShown: false,
      },
      safety: {
        enableContentGuard: true,
        bypass: [],
      },
      failedSecretKeys: [],
      secretWriteFailedKeys: [],
      // Defaults to false so existing users get the audit on first v0.15 launch.
      // The migration below sets `false` explicitly for upgraders; new installs
      // start with this default (also false).
      hasRunSensitiveAudit_v015: false,
      pendingMemoryAudit: [],
      shouldRunMemoryAudit: false,
      hasAcknowledgedDisclaimer: false,
      defaultAgentAutonomy: 'execute_review',
      petPosition: null,
      dndMode: false,
      petOpen: false,

      // ════════════════════════════════════════════════
      // Provider management actions (V2)
      // ════════════════════════════════════════════════

      addProvider: (config) => {
        const id = Date.now().toString(36) + Math.random().toString(36).substring(2, 8);
        // Trim whitespace that users may have accidentally pasted — otherwise
        // a trailing space in baseUrl produces /%20/v1/... when the URL is
        // appended with path segments. See urlUtils.normalizeBaseUrl.
        const cleanBaseUrl = (config.baseUrl ?? '').trim();
        const cleanApiKey = (config.apiKey ?? '').trim();
        set((s) => {
          const newProvider: ProviderInstance = {
            ...config,
            baseUrl: cleanBaseUrl,
            apiKey: cleanApiKey,
            id,
            status: 'unchecked',
            sortOrder: s.providers.length,
          };
          const providers = [...s.providers, newProvider];
          // If this is the first enabled provider, auto-select its first model
          const hasEnabledBefore = s.providers.some(p => p.enabled);
          const update: Partial<SettingsState> = { providers };
          if (!hasEnabledBefore && config.enabled && config.models.length > 0) {
            update.activeModel = { providerId: id, modelId: config.models[0].id };
          }
          return update;
        });
        // Mirror apiKey to encrypted secret store.
        fafSecretWrite(SECRET_KEYS.provider(id), writeSecretOrDelete(SECRET_KEYS.provider(id), cleanApiKey), `addProvider(${id})`);
        return id;
      },

      updateProvider: (id, patch) => {
        // Trim whitespace at the store boundary — same rationale as addProvider.
        const cleanPatch: Partial<ProviderInstance> = { ...patch };
        if (patch.baseUrl !== undefined) cleanPatch.baseUrl = patch.baseUrl.trim();
        if (patch.apiKey !== undefined) cleanPatch.apiKey = patch.apiKey.trim();
        set((s) => ({
          providers: s.providers.map(p => p.id === id ? { ...p, ...cleanPatch } : p),
        }));
        // Only touch the secret store when apiKey is actually being updated;
        // other patches (enabled flag, status, model list) must not clobber it.
        if (Object.prototype.hasOwnProperty.call(patch, 'apiKey')) {
          fafSecretWrite(
            SECRET_KEYS.provider(id),
            writeSecretOrDelete(SECRET_KEYS.provider(id), cleanPatch.apiKey ?? ''),
            `updateProvider(${id})`,
          );
        }
      },

      removeProvider: (id) => {
        set((s) => {
          const providers = s.providers.filter(p => p.id !== id);
          const update: Partial<SettingsState> = { providers };
          // If we removed the active provider, switch to first enabled
          if (s.activeModel.providerId === id) {
            const fallback = providers.find(p => p.enabled);
            if (fallback) {
              update.activeModel = {
                providerId: fallback.id,
                modelId: fallback.models[0]?.id ?? '',
              };
            } else {
              // No providers left — clear activeModel so UI shows "not configured"
              update.activeModel = { providerId: '', modelId: '' };
            }
          }
          return update;
        });
        fafSecretWrite(SECRET_KEYS.provider(id), deleteSecret(SECRET_KEYS.provider(id)), `removeProvider(${id})`);
      },

      // A managed provider's endpoint, credential and model list come from an
      // external system and are refreshed there. Registering is idempotent so a
      // credential rotation can reuse this same path.
      upsertManagedProvider: (input) => set((s) => {
        const existing = s.providers.find(p => p.id === input.id && p.source === 'managed');
        const entry: ProviderInstance = {
          ...existing,
          id: input.id,
          source: 'managed',
          name: input.name,
          enabled: true,
          apiFormat: 'openai-compatible',
          baseUrl: input.baseUrl,
          apiKey: input.apiKey,
          models: input.models,
          status: existing?.status ?? 'unchecked',
          userAdded: false,
          // Managed entries always head the list.
          sortOrder: Number.MAX_SAFE_INTEGER,
        };
        return { providers: [entry, ...s.providers.filter(p => p.id !== input.id || p.source !== 'managed')] };
      }),

      // The source check keeps a user-created provider that happens to share
      // the id from being removed along with the managed one.
      removeManagedProvider: (id) => set((s) => ({
        providers: s.providers.filter(p => !(p.id === id && p.source === 'managed')),
      })),

      markManagedProvidersReady: () => set((s) => {
        // reconcileActiveProvider mutates its argument; give it copies.
        const next = {
          providers: s.providers.map((p) => ({ ...p })),
          activeModel: { ...s.activeModel },
        };
        reconcileActiveProvider(next);
        return next;
      }),

      toggleProvider: (id) => set((s) => ({
        providers: s.providers.map(p =>
          p.id === id ? { ...p, enabled: !p.enabled } : p
        ),
      })),

      reorderProviders: (ids) => set((s) => ({
        providers: s.providers.map(p => ({
          ...p,
          sortOrder: ids.indexOf(p.id),
        })),
      })),

      setProviderStatus: (id, status, message, latency) => set((s) => ({
        providers: s.providers.map(p =>
          p.id === id ? {
            ...p,
            status,
            statusMessage: message,
            statusLatency: latency,
            lastChecked: Date.now(),
          } : p
        ),
      })),

      // ── Model selection ──

      selectModel: (providerId, modelId) => set((s) => {
        const newActive = { providerId, modelId };
        return { activeModel: newActive, recentModels: bumpRecentModels(s.recentModels, newActive) };
      }),

      toggleFavorite: (providerId, modelId) => set((s) => {
        const exists = s.favoriteModels.some(
          f => f.providerId === providerId && f.modelId === modelId
        );
        return {
          favoriteModels: exists
            ? s.favoriteModels.filter(f => !(f.providerId === providerId && f.modelId === modelId))
            : [...s.favoriteModels, { providerId, modelId }],
        };
      }),

      // ── Provider model management ──

      addModelToProvider: (providerId, model) => set((s) => ({
        providers: s.providers.map(p =>
          p.id === providerId
            ? { ...p, models: [...p.models, model] }
            : p
        ),
      })),

      removeModelFromProvider: (providerId, modelId) => set((s) => ({
        providers: s.providers.map(p =>
          p.id === providerId
            ? { ...p, models: p.models.filter(m => m.id !== modelId) }
            : p
        ),
      })),

      setProviderModels: (providerId, models) => set((s) => ({
        providers: s.providers.map(p =>
          p.id === providerId ? { ...p, models } : p
        ),
      })),

      // ── Auxiliary services ──

      setAuxiliaryWebSearch: (config) => {
        // Trim whitespace at the store boundary (same rationale as addProvider).
        const cleaned = config
          ? { ...config, apiKey: config.apiKey?.trim() ?? '', baseUrl: config.baseUrl?.trim() ?? '' }
          : config;
        set((s) => ({
          auxiliaryServices: { ...s.auxiliaryServices, webSearch: cleaned },
        }));
        fafSecretWrite(
          SECRET_KEYS.auxWebSearch,
          writeSecretOrDelete(SECRET_KEYS.auxWebSearch, cleaned?.apiKey ?? ''),
          'setAuxiliaryWebSearch',
        );
      },

      clearAuxiliaryImageGen: () => {
        set((s) => ({ auxiliaryServices: { ...s.auxiliaryServices, imageGen: undefined } }));
      },

      // ── Image-generation backends (V2, "C-a") ──

      addImageGenBackend: (config) => {
        const id = Date.now().toString(36) + Math.random().toString(36).substring(2, 8);
        // Trim whitespace at the store boundary (same rationale as addProvider).
        const cleanBaseUrl = (config.baseUrl ?? '').trim();
        const cleanApiKey = (config.apiKey ?? '').trim();
        set((s) => {
          const backend: ImageGenBackend = { ...config, baseUrl: cleanBaseUrl, apiKey: cleanApiKey, id };
          const backends = [...s.imageGeneration.backends, backend];
          // First backend configured becomes the default automatically.
          const defaultId = s.imageGeneration.defaultId ?? id;
          return { imageGeneration: { backends, defaultId } };
        });
        fafSecretWrite(SECRET_KEYS.imageGenBackend(id), writeSecretOrDelete(SECRET_KEYS.imageGenBackend(id), cleanApiKey), `addImageGenBackend(${id})`);
        return id;
      },

      updateImageGenBackend: (id, patch) => {
        const cleanPatch: Partial<Omit<ImageGenBackend, 'id'>> = { ...patch };
        if (patch.baseUrl !== undefined) cleanPatch.baseUrl = patch.baseUrl.trim();
        if (patch.apiKey !== undefined) cleanPatch.apiKey = patch.apiKey.trim();
        set((s) => ({
          imageGeneration: {
            ...s.imageGeneration,
            backends: s.imageGeneration.backends.map(b => b.id === id ? { ...b, ...cleanPatch } : b),
          },
        }));
        if (Object.prototype.hasOwnProperty.call(patch, 'apiKey')) {
          fafSecretWrite(
            SECRET_KEYS.imageGenBackend(id),
            writeSecretOrDelete(SECRET_KEYS.imageGenBackend(id), cleanPatch.apiKey ?? ''),
            `updateImageGenBackend(${id})`,
          );
        }
      },

      removeImageGenBackend: (id) => {
        set((s) => {
          const backends = s.imageGeneration.backends.filter(b => b.id !== id);
          const defaultId = s.imageGeneration.defaultId === id
            ? backends[0]?.id
            : s.imageGeneration.defaultId;
          return { imageGeneration: { backends, defaultId } };
        });
        fafSecretWrite(SECRET_KEYS.imageGenBackend(id), deleteSecret(SECRET_KEYS.imageGenBackend(id)), `removeImageGenBackend(${id})`);
      },

      setImageGenWatermark: (on) => set((s) => ({
        imageGeneration: { ...s.imageGeneration, watermark: on },
      })),
      setDefaultImageBackend: (id) => set((s) => ({
        imageGeneration: { ...s.imageGeneration, defaultId: id },
      })),

      // ════════════════════════════════════════════════
      // General settings actions (unchanged)
      // ════════════════════════════════════════════════

      setTheme: (theme) => set({ theme }),
      toggleSettings: () => set((s) => ({ showSettings: !s.showSettings })),
      toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
      toggleRightPanel: () => set((s) => ({ rightPanelCollapsed: !s.rightPanelCollapsed })),
      setRightPanelCollapsed: (collapsed) => set({ rightPanelCollapsed: collapsed }),
      setAgentMaxTurns: (agentMaxTurns) => set({ agentMaxTurns }),
      setMaxOutputTokens: (maxOutputTokens) => set({ maxOutputTokens }),
      setContextWindowSize: (contextWindowSize) => set({ contextWindowSize }),
      setLanguage: (lang) => {
        setLanguage(lang);
        set({ language: lang });
      },
      // Settings open as an overlay dialog over the current view — do NOT
      // switch viewMode, so the underlying view stays visible behind it.
      openSystemSettings: (tab) =>
        set((s) => ({
          systemSettingsOpen: true,
          activeSystemTab: tab ?? s.activeSystemTab,
          ...(tab && tab !== 'capabilities'
            ? { capabilitySetupTarget: null }
            : {}),
        })),
      requestCapabilitySetup: (target) =>
        set({
          systemSettingsOpen: true,
          activeSystemTab: 'capabilities',
          capabilitySetupTarget: target,
        }),
      clearCapabilitySetupTarget: () =>
        set({ capabilitySetupTarget: null }),
      closeSystemSettings: () =>
        set({ systemSettingsOpen: false, capabilitySetupTarget: null }),
      openAccountLogin: () => set({ accountLoginOpen: true }),
      closeAccountLogin: () => set({ accountLoginOpen: false }),
      setActiveSystemTab: (tab) => set({
        activeSystemTab: tab,
        ...(tab !== 'capabilities' ? { capabilitySetupTarget: null } : {}),
      }),
      setLabsFlag: (id, enabled) =>
        set((s) => ({ labs: { ...s.labs, [id]: enabled } })),
      openAutomation: (tab) =>
        set({
          viewMode: 'automation' as ViewMode,
          activeAutomationTab: tab ?? 'schedule',
        }),
      closeAutomation: () =>
        set({ viewMode: 'chat' as ViewMode }),
      setActiveAutomationTab: (tab) => set({ activeAutomationTab: tab }),
      // Neither opening nor closing the view clears the search words: they are
      // remembered per tab for the whole session, so re-entering Extensions
      // resumes the list the user had narrowed to.
      openExtensions: (tab, source) =>
        set(() => ({
          viewMode: 'extensions' as ViewMode,
          activeExtensionsTab: tab ?? 'plugins',
          // Always written, so a source left over from an unconsumed open
          // cannot leak into this one.
          pendingExtensionsSource: source ?? null,
        })),
      closeExtensions: () =>
        set({
          viewMode: 'chat' as ViewMode,
          installingItem: null,
          pendingExtensionsSource: null,
        }),
      clearPendingExtensionsSource: () => set({ pendingExtensionsSource: null }),
      setActiveExtensionsTab: (tab) => set({ activeExtensionsTab: tab }),
      setExtensionsSearchQuery: (tab, query) =>
        set((state) => ({
          extensionsSearchQueries: { ...state.extensionsSearchQueries, [tab]: query },
        })),
      openTeam: (tab) =>
        set((s) => ({ viewMode: 'team' as ViewMode, activeTeamTab: tab ?? s.activeTeamTab })),
      closeTeam: () => set({ viewMode: 'chat' as ViewMode }),
      setActiveTeamTab: (tab) => set({ activeTeamTab: tab }),
      setInstallingItem: (itemId) => set({ installingItem: itemId }),
      setViewMode: (viewMode) => set({ viewMode }),
      openTodos: () => set({ viewMode: 'todos' as ViewMode }),
      openInbox: () => set({ viewMode: 'inbox' as ViewMode }),
      setDefaultAgentAutonomy: (defaultAgentAutonomy) => set({ defaultAgentAutonomy }),
      toggleSkillEnabled: (skillName) => set((s) => ({
        disabledSkills: s.disabledSkills.includes(skillName)
          ? s.disabledSkills.filter((n) => n !== skillName)
          : [...s.disabledSkills, skillName],
      })),
      toggleAgentEnabled: (agentName) => set((s) => ({
        disabledAgents: s.disabledAgents.includes(agentName)
          ? s.disabledAgents.filter((n) => n !== agentName)
          : [...s.disabledAgents, agentName],
      })),
      setSandboxEnabled: (sandboxEnabled) => set({ sandboxEnabled }),
      setNetworkIsolationEnabled: (networkIsolationEnabled) => set({ networkIsolationEnabled }),
      setNetworkWhitelist: (networkWhitelist) => set({ networkWhitelist }),
      setAllowPrivateNetworks: (allowPrivateNetworks) => set({ allowPrivateNetworks }),
      setCloseAction: (closeAction) => set({ closeAction }),
      setComposerEnterBehavior: (composerEnterBehavior) => set({ composerEnterBehavior }),
      setUpdateInfo: (updateInfo) => set({ updateInfo }),
      setUpdateChecking: (updateChecking) => set({ updateChecking }),
      setLastUpdateCheck: (lastUpdateCheck) => set({ lastUpdateCheck }),
      setUpdateDownloadProgress: (updateDownloadProgress) => set({ updateDownloadProgress }),
      setUpdateInstalling: (updateInstalling) => set({ updateInstalling }),
      setUpdateRestartState: (updateRestarting, updateRestartError) => set({ updateRestarting, updateRestartError }),
      setUpdateDownloadError: (updateDownloadError) => set({ updateDownloadError }),
      setUpdaterUnsupported: (updaterUnsupported) => set({ updaterUnsupported }),
      setUserNickname: (userNickname) => set({ userNickname }),
      setUserAvatar: (userAvatar) => set({ userAvatar }),
      setGuideShown: (guideShown) => set({ guideShown }),
      openGuide: () => set({ guideOpen: true }),
      // Closing the guide also marks it as shown so first-launch auto-open never re-triggers.
      closeGuide: () => set({ guideOpen: false, guideShown: true }),
      setBehaviorSensorEnabled: (behaviorSensorEnabled) => set({ behaviorSensorEnabled }),
      setTelemetryOptOut: (telemetryOptOut) => set({ telemetryOptOut }),
      grantBrowserPermissionTargets: (resource, targets, shouldApply) => {
        // Capture the exact prompt scope before waiting for another window's lock.
        const captured = targets.map(({ origin, embeddedIn }) => ({ origin, embeddedIn }));
        return editBrowserPermissionConfig((config) => shouldApply()
          ? grantBrowserPermissionTargets(config, resource, captured) : null);
      },
      setBrowserPermissionDefault: (resource, decision) => editBrowserPermissionConfig((config) => {
        if (!isBrowserDefaultDecision(decision) || !['browse', 'upload', 'script'].includes(resource)) return null;
        return { ...config, defaults: { ...config.defaults, [resource]: decision } };
      }),
      setBrowserSiteResourcePermission: (origin, resource, decision, shouldApply, embeddedIn) => editBrowserPermissionConfig((config) => {
        if (shouldApply && !shouldApply()) return null;
        if (!isExactBrowserPermissionOrigin(origin) || !['browse', 'upload', 'script'].includes(resource)
          || (decision !== 'inherit' && !isBrowserDefaultDecision(decision))) return null;
        if (embeddedIn !== undefined) {
          if (!isExactBrowserPermissionOrigin(embeddedIn)) return null;
          const sites = config.embeddedSites[embeddedIn] ?? {};
          return { ...config, embeddedSites: { ...config.embeddedSites, [embeddedIn]: {
            ...sites, [origin]: { ...(sites[origin] ?? { browse: 'inherit', upload: 'inherit', script: 'inherit' }), [resource]: decision },
          } } };
        }
        return { ...config, sites: { ...config.sites, [origin]: { ...emptyBrowserSiteRule(), ...config.sites[origin], [resource]: decision } } };
      }),
      setBrowserEmbeddedRule: async (topOrigin, origin, rule, expectedRule, shouldApply) => {
        const next = rule ? { ...rule } : null;
        const expected = expectedRule ? { ...expectedRule } : null;
        let conflict = false;
        const saved = await editBrowserPermissionConfig((config) => {
          if (shouldApply && !shouldApply()) return null;
          if (!isExactBrowserPermissionOrigin(topOrigin) || !isExactBrowserPermissionOrigin(origin)) return null;
          const current = config.embeddedSites[topOrigin]?.[origin] ?? null;
          if (current === null ? expected !== null : expected === null
            || current.browse !== expected.browse || current.upload !== expected.upload || current.script !== expected.script) {
            conflict = true;
            return null;
          }
          const sites = { ...config.embeddedSites[topOrigin] };
          if (next && !parseBrowserPermissionConfig({ ...config, embeddedSites: { ...config.embeddedSites, [topOrigin]: { ...sites, [origin]: next } } })) return null;
          if (!next || Object.values(next).every((value) => value === 'inherit')) delete sites[origin];
          else sites[origin] = next;
          const embeddedSites = { ...config.embeddedSites, [topOrigin]: sites };
          if (!Object.keys(sites).length) delete embeddedSites[topOrigin];
          return { ...config, embeddedSites };
        });
        return saved ? 'saved' : conflict ? 'conflict' : 'failed';
      },
      setBrowserSiteBlocked: (origin, blocked) => editBrowserPermissionConfig((config) => {
        if (!isExactBrowserPermissionOrigin(origin) || typeof blocked !== 'boolean') return null;
        return { ...config, sites: { ...config.sites, [origin]: { ...emptyBrowserSiteRule(), ...config.sites[origin], blocked } } };
      }),
      setBrowserSiteRule: async (origin, nextRule, expectedRule, shouldApply) => {
        const next = { ...nextRule };
        const expected = expectedRule ? { ...expectedRule } : null;
        let conflict = false;
        const saved = await editBrowserPermissionConfig((config) => {
          if (shouldApply && !shouldApply()) return null;
          if (!isExactBrowserPermissionOrigin(origin)) return null;
          const current = config.sites[origin] ?? null;
          if (current === null ? expected !== null : expected === null
            || current.blocked !== expected.blocked || current.browse !== expected.browse
            || current.upload !== expected.upload || current.script !== expected.script) {
            conflict = true;
            return null;
          }
          const sites = { ...config.sites, [origin]: next };
          if (!parseBrowserPermissionConfig({ ...config, sites })) return null;
          if (!next.blocked && next.browse === 'inherit' && next.upload === 'inherit' && next.script === 'inherit') delete sites[origin];
          return { ...config, sites };
        });
        return saved ? 'saved' : conflict ? 'conflict' : 'failed';
      },
      removeBrowserSiteRule: (origin, expectedRule, shouldApply) =>
        get().setBrowserSiteRule(origin, emptyBrowserSiteRule(), expectedRule, shouldApply).then((result) => result === 'saved'),
      setBrowserSitePermission: (origin, verdict, options) => set((state) => {
        // The scope lives and dies with the verdict it qualifies: a block, or a
        // grant given anywhere the user authorized this origin directly,
        // leaves nothing scoped behind.
        const viaEmbed = { ...state.browserSiteGrantViaEmbed };
        const page = verdict === 'allowed' ? options?.viaEmbedPage : undefined;
        if (page !== undefined) {
          const previous = viaEmbed[origin];
          // Granting the same region on a SECOND page adds that page rather
          // than replacing the first: each click was its own human act, and
          // dropping the earlier one would revoke a grant nobody took back.
          // A legacy scope (`{}` — "any page, page unknown") already covers
          // this one, so naming a page there would NARROW it; left alone.
          viaEmbed[origin] = previous !== undefined && Object.keys(previous).length === 0
            ? {}
            : { ...(previous ?? {}), [page]: true };
        } else delete viaEmbed[origin];
        return {
          browserSitePermissions: mintBrowserSiteVerdicts({
            ...state.browserSitePermissions,
            [origin]: verdict,
          }),
          browserSiteGrantViaEmbed: viaEmbed,
          ...beginBrowserFieldWrite('browserSitePermissions', state.browserConfigRevisions),
        };
      }),
      removeBrowserSitePermission: (origin) => set((state) => {
        const next: Record<string, 'allowed' | 'denied'> = { ...state.browserSitePermissions };
        delete next[origin];
        const viaEmbed = { ...state.browserSiteGrantViaEmbed };
        delete viaEmbed[origin];
        return {
          browserSitePermissions: mintBrowserSiteVerdicts(next),
          browserSiteGrantViaEmbed: viaEmbed,
          ...beginBrowserFieldWrite('browserSitePermissions', state.browserConfigRevisions),
        };
      }),
      // Normalized on write, not just on read: the persisted policy must never
      // say something the gate will not honor — a setting that lies about what
      // it does. What the normalizer enforces is SHAPE, not product policy: a
      // malformed row clamps to the strictest state.
      //
      // `scripting: 'allow'` IS storable and passes through untouched. What it
      // buys an automatic run is decided at the gate, not here: the master
      // switch must be on, the site must carry a standing 'allowed' verdict,
      // and the page must not be high-risk (`decideBrowserOperation`).
      setBrowserOperationState: (opClass, verdict) => set((state) => ({
        browserOperationPolicy: normalizeBrowserOperationPolicy({
          ...state.browserOperationPolicy,
          [opClass]: verdict,
        }),
        ...beginBrowserFieldWrite('browserOperationPolicy', state.browserConfigRevisions),
      })),
      setAllowUnattendedBrowser: (allowUnattendedBrowser) => set((state) => ({
        allowUnattendedBrowser,
        ...beginBrowserFieldWrite('allowUnattendedBrowser', state.browserConfigRevisions),
      })),
      setIMAllowLanWebhook: (allowLanWebhook) =>
        set((state) => ({ imChannel: { ...state.imChannel, allowLanWebhook } })),
      /**
       * Put a confirmed value back, without treating it as a new edit: no
       * status, no queue entry, and the revision is the one that value already
       * carries. Used for a rollback after a failed write, and for adopting a
       * newer value another window stored.
       */
      restoreBrowserConfigField: (field, value, revision, companions) => set((state) => ({
        ...(field === 'browserPermissionConfigV2'
          ? { browserPermissionConfigV2: parseBrowserPermissionConfig(value) ?? migrateBrowserPermissionConfig({ browserPermissionConfigV2: value ?? {} }) }
          : field === 'browserSitePermissions'
          ? {
            browserSitePermissions: mintBrowserSiteVerdicts(
              value as Record<string, 'allowed' | 'denied'>,
            ),
            // An absent companion is not a reason to keep this window's copy:
            // the adopted value is taken WHOLE, companions included, so one
            // store wins rather than a splice of two. The cost of that (a mark
            // dropped by an older build that never knew about marks widens the
            // grant) is stated where the rule lives —
            // `BROWSER_CONFIG_COMPANION_FIELDS` in browserConfigPersistence.ts.
            // Normalized, not cast: an adopted blob can come from a build
            // that wrote the pre-v51 shape (a bare `true`), and that path
            // never passes through `migrate`.
            browserSiteGrantViaEmbed:
              normalizeBrowserSiteGrantScopes(companions?.browserSiteGrantViaEmbed),
          }
          : field === 'browserOperationPolicy'
            ? { browserOperationPolicy: normalizeBrowserOperationPolicy(value) }
            : { allowUnattendedBrowser: value === true }),
        browserConfigRevisions: { ...state.browserConfigRevisions, [field]: revision },
      })),
      retryBrowserConfigSave: (field) => {
        if (field === 'browserPermissionConfigV2') {
          if (lastBrowserPermissionEdit) editBrowserPermissionConfig(lastBrowserPermissionEdit);
          return;
        }
        set((state) => {
        const attempted = lastAttemptedBrowserConfig.get(field);
        // Nothing recorded means nothing failed (or it already succeeded on a
        // later attempt). Re-saving the current value would report a success
        // that answers no question.
        if (attempted === undefined) return {};
        lastAttemptedBrowserConfig.delete(field);
        return {
          ...(field === 'browserSitePermissions'
            ? {
              browserSitePermissions: mintBrowserSiteVerdicts(
                attempted.value as Record<string, 'allowed' | 'denied'>,
              ),
              browserSiteGrantViaEmbed:
                normalizeBrowserSiteGrantScopes(attempted.companions.browserSiteGrantViaEmbed),
            }
            : field === 'browserOperationPolicy'
              ? { browserOperationPolicy: normalizeBrowserOperationPolicy(attempted.value) }
              : { allowUnattendedBrowser: attempted.value === true }),
          ...beginBrowserFieldWrite(field, state.browserConfigRevisions),
        };
        });
      },
      discardFailedBrowserConfigSave: (field) => {
        if (field === 'browserPermissionConfigV2') lastBrowserPermissionEdit = null;
        browserConfigWriteQueue.delete(field);
        lastAttemptedBrowserConfig.delete(field);
        useBrowserSaveStatusStore.getState().clearBrowserSaveStatus(field);
      },
      setComputerUseEnabled: (computerUseEnabled) => {
        set({ computerUseEnabled });
        syncComputerUseGate(computerUseEnabled);
      },
      setPreventSleep: (preventSleep) => set({ preventSleep }),
      setSoulInitialized: (soulInitialized) => set({ soulInitialized }),
      setProactivity: (level) =>
        set((s) => ({ soul: { ...s.soul, proactivity: level } })),
      setDraftsOnboardingShown: (shown) =>
        set((s) => ({ soul: { ...s.soul, draftsOnboardingShown: shown } })),
      saveMemoryAudit: pending => set({ pendingMemoryAudit: pending, hasRunSensitiveAudit_v015: pending.length === 0 }),
      setShouldRunMemoryAudit: (run) => set({ shouldRunMemoryAudit: run }),
      setHasAcknowledgedDisclaimer: (v) => set({ hasAcknowledgedDisclaimer: v }),
      setContentGuardEnabled: (enabled) =>
        set((s) => ({ safety: { ...s.safety, enableContentGuard: enabled } })),
      setPermissionMode: (mode) => set({ permissionMode: mode }),

      clearAllStoredKeys: async () => {
        const s = useSettingsStore.getState();
        // This action is scoped to API keys. Delete those exact entries so an
        // unrelated account credential in the same OS store remains intact.
        const knownKeys = [
          ...userOwnedProviders(s.providers).map((p) => SECRET_KEYS.provider(p.id)),
          SECRET_KEYS.auxWebSearch,
          SECRET_KEYS.auxImageGen,
          ...s.imageGeneration.backends.map((b) => SECRET_KEYS.imageGenBackend(b.id)),
        ];
        try {
          const outcomes = await Promise.allSettled(knownKeys.map((key) => deleteSecret(key)));
          const failure = outcomes.find((outcome) => outcome.status === 'rejected');
          if (failure?.status === 'rejected') throw failure.reason;
        } catch (err) {
          console.warn('[secrets] clearAll backend failed:', err);
          // Continue anyway — at minimum blank the in-memory keys so the
          // user sees immediate effect. Next bootstrap will re-report any
          // orphaned entries the backend couldn't remove.
        }
        set((state) => ({
          providers: state.providers.map((p) => (p.source === 'managed' ? p : { ...p, apiKey: '' })),
          auxiliaryServices: {
            ...(state.auxiliaryServices.webSearch && {
              webSearch: { ...state.auxiliaryServices.webSearch, apiKey: '' },
            }),
            ...(state.auxiliaryServices.imageGen && {
              imageGen: { ...state.auxiliaryServices.imageGen, apiKey: '' },
            }),
          },
          imageGeneration: {
            ...state.imageGeneration,
            backends: state.imageGeneration.backends.map((b) => ({ ...b, apiKey: '' })),
          },
          failedSecretKeys: [],
          secretWriteFailedKeys: [],
        }));
      },
      setPetPosition: (pos) => set({ petPosition: pos }),
      setDndMode: (dnd) => set({ dndMode: dnd }),
      setPetOpen: (open) => set({ petOpen: open }),
    }),
    {
      // Literal, not `SETTINGS_STORAGE_KEY`: `tests/e2e/storeVersions.ts` reads
      // this store's persisted version by matching `name: '<key>', version: N`
      // in this source file, so that a seeded localStorage entry can never
      // drift from the app's own version. A constant here would break it.
      name: 'abu-settings',
      version: 57,
      // The default is `createJSONStorage(() => localStorage)`; this is the
      // same thing with a per-field merge and a read-back confirmation for the
      // browser authorization fields (S18). See `settingsStateStorage`.
      //
      // Declared AFTER `version` on purpose: `tests/e2e/storeVersions.ts`
      // matches `name: '<key>', version: N` with only whitespace and comments
      // allowed between the two, so anything else in that gap silently breaks
      // the probe that keeps e2e seeds from drifting.
      storage: createJSONStorage(() => {
        const isPetWindow = typeof window !== 'undefined'
          && new URL(window.location.href).pathname.endsWith('/pet.html');
        if (!isPetWindow) return settingsStateStorage;
        // The main window owns saved settings. Pet actions send their changes
        // there; hydration and permission synchronization only update this copy.
        return {
          getItem: settingsStateStorage.getItem,
          setItem: () => {},
          removeItem: () => {},
        };
      }),
      migrate: (persisted: unknown, version: number) => {
        const state = persisted as Record<string, unknown>;

        // ════════════════════════════════════════════════
        // V52: `imChannel.allowLanWebhook` — the LAN callback opt-in. False
        // for every existing store, which is the whole point: an install that
        // already carries a heartbeat plugin was binding 0.0.0.0 without ever
        // being asked, and the upgrade closes that listener rather than
        // grandfathering it.
        // ════════════════════════════════════════════════
        if (version < 52) {
          const current = state.imChannel;
          const record = current && typeof current === 'object' && !Array.isArray(current)
            ? current as Record<string, unknown>
            : {};
          state.imChannel = { ...record, allowLanWebhook: record.allowLanWebhook === true };
        }

        // ════════════════════════════════════════════════
        // V50: `browserOperationPolicy.upload` — the fourth operation class
        // (batch-三 T5). Sending a local file into a page used to have no row
        // of its own because there was no tool that did it; `upload_file` is
        // that tool, and under the 2026-09-07 ruling its row is an ORDINARY
        // one: 允许 / 每次询问 / 拒绝, default 每次询问, read the same way a
        // click's row is. (An earlier draft of this row had no 「允许」 tier
        // and refused every automatic run outright; that 口径 is gone —
        // 「不区分有人无人值守，只要用户授权就算自动，不授权就要申请」.)
        //
        // `normalizeBrowserOperationPolicy` writes the row: a missing key
        // clamps to `STRICTEST_OPERATION_STATE` (`'ask'`), which is also the
        // reviewed default here, so the upgrade and corruption paths agree
        // without a second literal. Nobody gains a capability by upgrading:
        // an upgraded store lands on 每次询问, and the site still has to be
        // authorized before anything runs without a dialog.
        // ════════════════════════════════════════════════
        if (version < 50) {
          state.browserOperationPolicy = state.browserOperationPolicy === undefined
            ? DEFAULT_BROWSER_OPERATION_POLICY
            : normalizeBrowserOperationPolicy(state.browserOperationPolicy);
        }

        // ════════════════════════════════════════════════
        // V48: `browserConfigRevisions` — one monotonic counter per browser
        // authorization field, so a write from a second window keeps whichever
        // side of each field is newer instead of overwriting the lot (S18).
        //
        // Starting every counter at 0 is correct rather than merely
        // convenient: an upgraded store has exactly one writer, so there is no
        // ordering to reconstruct, and 0 is the value a missing counter is
        // read as anyway (`readBrowserConfigRevisions`). The first edit after
        // the upgrade bumps past whatever it finds on disk, which is what makes
        // a second window that upgrades later still able to win its own field.
        // ════════════════════════════════════════════════
        if (version < 48) {
          state.browserConfigRevisions = { ...INITIAL_BROWSER_CONFIG_REVISIONS };
        }

        // ════════════════════════════════════════════════
        // V47: `browserOperationPolicy` collapses its two run-mode columns
        // into ONE row per operation class (2026-09-04 product ruling —
        // «不应该分在不在场，只要得到了用户允许，都能做»). The surviving values
        // are the ATTENDED column's: that is where the user said what Abu may
        // do, and what an automatic run may additionally do is decided by the
        // master switch, the standing site grant and the high-risk rule —
        // none of which moved. `normalizeBrowserOperationPolicy` reads either
        // shape, so this branch is the same one-liner for a v46 store
        // carrying the old shape and for anything older.
        //
        // No released build ever persisted 46 (`dev`, `main` and v0.42.0 all
        // write 45), so the two-column shape exists only on this branch's
        // development machines and in its e2e stores — a real install steps
        // 45 → 47 and the legacy sniff never fires for it.
        // ════════════════════════════════════════════════
        if (version < 47) {
          state.browserOperationPolicy = state.browserOperationPolicy === undefined
            ? DEFAULT_BROWSER_OPERATION_POLICY
            : normalizeBrowserOperationPolicy(state.browserOperationPolicy);
        }

        // ════════════════════════════════════════════════
        // V46: unattended browser master switch (batch-二「无人值守授权闭环」
        // T1). Fail-safe by construction: it defaults to false, so no existing
        // scheduled task / trigger / IM run gains browser access it didn't
        // already have.
        //
        // Its `browserOperationPolicy` line is gone: V47 above rewrites that
        // field for every store older than 47 — which is every store this
        // branch can see — using the same absent/normalize rule, so a second
        // copy here could only drift from it.
        // ════════════════════════════════════════════════
        if (version < 46) {
          state.allowUnattendedBrowser = state.allowUnattendedBrowser === true;
        }

        if (version < 44) {
          // Browser site permissions start empty: every site keeps asking until
          // the user explicitly settles it from the confirmation dialog.
          if (state.browserSitePermissions === undefined) state.browserSitePermissions = {};
        }

        // ════════════════════════════════════════════════
        // V51: `browserSiteGrantViaEmbed` gains a SCOPE. Until v50 a mark was
        // a bare `true` and the gate withheld it from unattended runs; the
        // 2026-09-07 ruling replaced that with "valid inside the page it was
        // given on". Old marks do not say which page that was, so they migrate
        // to the empty scope — "only as an embedded region, page unknown".
        // That neither widens what the user gave (it never becomes a standing
        // grant for visiting the site directly) nor silently revokes it, and
        // `viaEmbedScopeCovers` reads both shapes, so there is one rule and
        // not two. `normalizeBrowserSiteGrantScopes` does the conversion.
        // ════════════════════════════════════════════════
        if (version < 51) {
          state.browserSiteGrantViaEmbed =
            normalizeBrowserSiteGrantScopes(state.browserSiteGrantViaEmbed);
        }

        // ════════════════════════════════════════════════
        // V49: `browserSiteGrantViaEmbed`. Every grant that already exists was
        // minted before the merged embedded-region prompt could mark one, so
        // an empty map is the truthful answer: nothing stored so far is known
        // to have come in that way, and an unmarked grant is a full one.
        // ════════════════════════════════════════════════
        if (version < 49) {
          if (state.browserSiteGrantViaEmbed === undefined) state.browserSiteGrantViaEmbed = {};
        }

        // ════════════════════════════════════════════════
        // V45: Composer Enter behavior. Existing users keep the behavior they
        // already have muscle memory for — Enter sends — so this defaults to
        // 'enter' rather than to the new option.
        // ════════════════════════════════════════════════
        if (version < 45) {
          if (state.composerEnterBehavior === undefined) state.composerEnterBehavior = 'enter';
        }

        // ════════════════════════════════════════════════
        // V42: One-time theme reset to 'light'. Before 2026-07-04 (commit
        // a8988b9) the store default was 'dark'. Because `theme` is persisted
        // (it's in the partialize whitelist), every pre-fix user had 'dark'
        // written to their local `abu-settings` even if they never opened the
        // theme setting — so changing the default to 'light' only ever reached
        // users with empty storage, and upgraders stayed dark. This resets the
        // persisted value to 'light' exactly once.
        // Trade-off (product-accepted): a user who *deliberately* chose dark is
        // also reset and must re-toggle — after which it sticks, since this
        // branch is guarded by `version < 42` and runs only on the upgrade past 41.
        // ════════════════════════════════════════════════
        if (version < 42) {
          state.theme = 'light';
        }

        if (version < 43) {
          // New opt-out defaults to "still reporting" so upgrading does not
          // silently change what an existing install already does; the point of
          // this version is that the switch now exists at all.
          if (state.telemetryOptOut === undefined) state.telemetryOptOut = false;
        }

        // NOTE: the V41 "imageGeneration independent config (C-a)" step lives at
        // the BOTTOM of this migrate() (just before `return state`), NOT here.
        // It depends on `auxiliaryServices.imageGen` already existing, which the
        // V14 branch materializes from the legacy flat fields further down — and
        // migrate branches run top-to-bottom in DESCENDING version order, so V14
        // runs after this point. Running V41 here would read an undefined
        // `auxiliaryServices` for ≤13 users and silently drop their config.

        // ════════════════════════════════════════════════
        // V40: sink the model-varying subset of provider-level declaredCapabilities
        // down onto each model (per-model overrides). Additive & non-destructive:
        // provider-level object stays (fallback + endpoint-level fields kept), and a
        // model that already declares a field is not clobbered. Behavior unchanged —
        // every model just inherits what the whole provider declared before.
        // ════════════════════════════════════════════════
        if (version < 40) {
          if (Array.isArray(state.providers)) {
            const MODEL_FIELDS = [
              'supportsTools', 'supportsImages', 'supportsReasoning',
              'supportedEfforts', 'maxInputTokens', 'maxOutputTokens',
            ] as const;
            for (const p of state.providers as Array<Record<string, unknown>>) {
              const declared = p?.declaredCapabilities as Record<string, unknown> | undefined;
              if (!declared || typeof declared !== 'object') continue;
              const models = p.models as Array<Record<string, unknown>> | undefined;
              if (!Array.isArray(models)) continue;
              for (const m of models) {
                if (!m || typeof m !== 'object') continue;
                const existing = (m.declaredCapabilities as Record<string, unknown> | undefined) ?? {};
                const next: Record<string, unknown> = { ...existing };
                let touched = false;
                for (const f of MODEL_FIELDS) {
                  if (declared[f] !== undefined && next[f] === undefined) {
                    next[f] = declared[f];
                    touched = true;
                  }
                }
                if (touched) m.declaredCapabilities = next;
              }
            }
          }
        }

        // ════════════════════════════════════════════════
        // V39: ProviderInstance gains `declaredCapabilities` (optional).
        // Existing providers get the key explicitly set to undefined so
        // downstream code can rely on `'declaredCapabilities' in p` as a
        // reliable "migrated" sentinel. undefined → fall back to auto-detect.
        // Non-breaking: existing behaviour is unchanged.
        // ════════════════════════════════════════════════
        if (version < 39) {
          if (Array.isArray(state.providers)) {
            for (const p of state.providers as Array<Record<string, unknown>>) {
              if (p && typeof p === 'object' && !('declaredCapabilities' in p)) {
                p.declaredCapabilities = undefined;
              }
            }
          }
        }

        // ════════════════════════════════════════════════
        // V38: Desktop pet became a two-level Labs feature — the `pet` unlock
        // flag now lives in `settings.labs` (was previously implicit in petOpen).
        // Preserve continuity: anyone who already had the pet open stays
        // "unlocked" so their pet isn't force-hidden on upgrade.
        // ════════════════════════════════════════════════
        if (version < 38) {
          if (typeof state.labs !== 'object' || state.labs === null || Array.isArray(state.labs)) {
            state.labs = {};
          }
          if (state.petOpen === true) {
            (state.labs as Record<string, boolean>)['pet'] = true;
          }
        }

        // ════════════════════════════════════════════════
        // V37: Add petOpen — remembers whether the desktop pet was open
        // across restarts (mirrors Codex's petOpenIntent behavior).
        // ════════════════════════════════════════════════
        if (version < 37) {
          if (state.petOpen === undefined) state.petOpen = false;
        }

        // ════════════════════════════════════════════════
        // V36: Add petPosition + dndMode for the desktop pet.
        // ════════════════════════════════════════════════
        if (version < 36) {
          if (state.petPosition === undefined) state.petPosition = null;
          if (state.dndMode === undefined) state.dndMode = false;
        }

        // ════════════════════════════════════════════════
        // V35: Add Labs (experimental features) opt-in map.
        // ════════════════════════════════════════════════
        if (version < 35) {
          if (typeof state.labs !== 'object' || state.labs === null || Array.isArray(state.labs)) {
            state.labs = {};
          }
        }

        // ════════════════════════════════════════════════
        // V34: Add 'system' option for theme; preserve existing value.
        // ════════════════════════════════════════════════
        if (version < 34) {
          // 'system' option added for theme; existing 'dark'/'light' values remain valid.
        }

        // ════════════════════════════════════════════════
        // V33: Add defaultAgentAutonomy for Todos × Agent assignment.
        // Default to 'execute_review' — Agent acts, user reviews result.
        // ════════════════════════════════════════════════

        if (version < 33) {
          try {
            const validValues = ['suggest', 'plan_confirm', 'execute_review', 'autonomous'];
            if (typeof state.defaultAgentAutonomy !== 'string' || !validValues.includes(state.defaultAgentAutonomy)) {
              state.defaultAgentAutonomy = 'execute_review';
            }
          } catch (err) {
            console.error('[settingsStore] V33 migration failed:', err);
          }
        }

        // ════════════════════════════════════════════════
        // V32: Add preventSleep setting (default false — opt-in only).
        // ════════════════════════════════════════════════
        if (version < 32) {
          try {
            if (typeof state.preventSleep !== 'boolean') {
              state.preventSleep = false;
            }
          } catch (err) {
            console.error('[settingsStore] V32 migration failed:', err);
          }
        }

        // ════════════════════════════════════════════════
        // V31: Add hasAcknowledgedDisclaimer flag. Existing users start
        // with false so the first-launch banner shows once on upgrade.
        // ════════════════════════════════════════════════
        if (version < 31) {
          try {
            if (typeof state.hasAcknowledgedDisclaimer !== 'boolean') {
              state.hasAcknowledgedDisclaimer = false;
            }
          } catch (err) {
            console.error('[settingsStore] V31 migration failed:', err);
          }
        }

        // ════════════════════════════════════════════════
        // V30: Permission modes reworked to a 3-tier autonomy axis
        // (standard / smart / autonomous). Map the old default/auto/strict
        // values to 'standard' — the closest daily-driver tier. 'strict' was
        // effectively unusable (confirmed even reads); 'auto' barely differed
        // from default. Nobody auto-migrates into 'smart'/'autonomous' (opt-in).
        // ════════════════════════════════════════════════
        if (version < 30) {
          try {
            const s = state as Record<string, unknown>;
            if (s.permissionMode !== 'autonomous' && s.permissionMode !== 'smart') {
              s.permissionMode = 'standard';
            }
          } catch (err) {
            console.error('[settingsStore] migration step "V30 permissionMode 3-tier" failed:', err);
          }
        }

        // ════════════════════════════════════════════════
        // V29: Rewrite LM Studio baseUrl from localhost to 127.0.0.1.
        // Same Windows IPv6 issue as Ollama (V28): localhost resolves to ::1
        // while LM Studio listens on 127.0.0.1 (IPv4).
        // ════════════════════════════════════════════════
        if (version < 29) {
          try {
            if (Array.isArray(state.providers)) {
              (state.providers as Array<Record<string, unknown>>).forEach(p => {
                if (p.id === 'lmstudio' && p.baseUrl === 'http://localhost:1234/v1') {
                  p.baseUrl = 'http://127.0.0.1:1234/v1';
                }
              });
            }
          } catch (err) {
            console.error('[settingsStore] migration step "V29 lmstudio localhost fix" failed:', err);
          }
        }

        // ════════════════════════════════════════════════
        // V28: Rewrite Ollama baseUrl from localhost to 127.0.0.1.
        // Windows resolves localhost to ::1 (IPv6) while Ollama listens on
        // 127.0.0.1 (IPv4), causing connection failures on Windows.
        // ════════════════════════════════════════════════
        if (version < 28) {
          try {
            if (Array.isArray(state.providers)) {
              (state.providers as Array<Record<string, unknown>>).forEach(p => {
                if (p.id === 'ollama' && p.baseUrl === 'http://localhost:11434') {
                  p.baseUrl = 'http://127.0.0.1:11434';
                }
              });
            }
          } catch (err) {
            console.error('[settingsStore] migration step "V28 ollama localhost fix" failed:', err);
          }
        }

        // ════════════════════════════════════════════════
        // V27: Inject lmstudio builtin provider for existing users.
        // Added as a first-class local provider alongside Ollama.
        // ════════════════════════════════════════════════
        if (version < 27) {
          try {
            if (Array.isArray(state.providers)) {
              const providers = state.providers as Array<Record<string, unknown>>;
              if (!providers.some(p => p.id === 'lmstudio')) {
                providers.push({
                  id: 'lmstudio',
                  source: 'builtin',
                  name: 'LM Studio',
                  enabled: false,
                  apiFormat: 'openai-compatible',
                  baseUrl: 'http://localhost:1234/v1',
                  apiKey: '',
                  models: [],
                  status: 'unchecked',
                  sortOrder: providers.length,
                  userAdded: false,
                });
              }
            }
          } catch (err) {
            console.error('[settingsStore] migration step "V27 lmstudio builtin provider" failed:', err);
          }
        }

        // ════════════════════════════════════════════════
        // V26: Add hasRunSensitiveAudit_v015 flag. Existing upgraders get
        // false → onboarding dialog runs once on next launch and detects any
        // pre-v0.15 memories that look sensitive (id cards, bank cards, etc.)
        // so they can be marked private before Phase 2 auto-injection starts
        // surfacing them to the LLM each turn.
        // ════════════════════════════════════════════════
        if (version < 26) {
          const s = state as Record<string, unknown>;
          if (typeof s.hasRunSensitiveAudit_v015 !== 'boolean') {
            s.hasRunSensitiveAudit_v015 = false;
          }
        }


        // Each version branch is wrapped so a failure in one step doesn't
        // wipe the user's entire settings snapshot. Zustand's default
        // behavior on migrate throw is to fall back to the initial state —
        // catastrophic for a store this large. Inner try/catch keeps
        // downstream branches running (they're all additive-with-defaults,
        // so partial migration is strictly safer than full reset).
        const step = (label: string, fn: () => void) => {
          try {
            fn();
          } catch (err) {
            console.error(
              `[settingsStore] migration step "${label}" failed; preserving pre-step state:`,
              err,
            );
          }
        };

        // ════════════════════════════════════════════════
        // V25: Backfill `userAdded` for providers the user already configured.
        // Before this field existed, AIServicesSection used
        // `enabled || apiKey != ''` as a proxy for "user added this", which
        // made Ollama / decrypt-failed / cleared-key providers vanish from
        // the list when toggled off. Mark every provider that is currently
        // enabled or has a stored apiKey as userAdded so they survive the
        // toggle, and treat all custom providers as added by definition.
        // ════════════════════════════════════════════════
        if (version < 25) step('V25 backfill provider.userAdded', () => {
          if (!Array.isArray(state.providers)) return;
          state.providers = (state.providers as Array<Record<string, unknown>>).map((p) => {
            if (p.userAdded === true) return p;
            const enabled = p.enabled === true;
            const apiKey = typeof p.apiKey === 'string' ? p.apiKey.trim() : '';
            const isCustom = p.source === 'custom';
            if (isCustom || enabled || apiKey.length > 0) {
              return { ...p, userAdded: true };
            }
            return p;
          });
        });

        // ════════════════════════════════════════════════
        // V24: Remove temperature / enableThinking / thinkingBudget from persisted state.
        // These are now internal constants — users no longer configure them.
        if (version < 24) step('V24 drop user-configurable inference params', () => {
          delete (state as Record<string, unknown>).temperature;
          delete (state as Record<string, unknown>).enableThinking;
          delete (state as Record<string, unknown>).thinkingBudget;
        });

        // V23: Backfill model capabilities for existing users.
        // Before this version, models fetched from provider APIs or created from
        // the static PROVIDER_CONFIGS list had an empty capabilities array, so
        // thinking/vision badges never appeared in ModelSelector. This one-shot
        // pass runs deriveUiCaps on every stored model that has no capabilities.
        // ════════════════════════════════════════════════
        if (version < 23) step('V23 backfill model capabilities', () => {
          if (!Array.isArray(state.providers)) return;
          state.providers = (state.providers as Array<Record<string, unknown>>).map((p) => {
            const models = p.models as Array<Record<string, unknown>> | undefined;
            if (!Array.isArray(models)) return p;
            return {
              ...p,
              models: models.map((m) => {
                if (Array.isArray(m.capabilities) && m.capabilities.length > 0) return m;
                const id = typeof m.id === 'string' ? m.id : '';
                return { ...m, capabilities: deriveUiCaps(id) };
              }),
            };
          });
        });

        // ════════════════════════════════════════════════
        // V22: Strip stale `capabilities.webSearch` from persisted Volcengine
        // provider. Volcengine's Coding Plan endpoint (/api/coding/v3) is a
        // multi-vendor aggregator that only accepts strict OpenAI function-form
        // tools; the previously-declared `{type:'web_search', web_search:{...}}`
        // toolSpec was unconditionally injected into body.tools and made every
        // request crash with "missing tools.function parameter". The capability
        // was removed from PROVIDER_CONFIGS; this one-shot cleanup makes UI
        // badges (ProviderCard, ModelSelector, AIServicesSection) agree with
        // the actual endpoint behavior for users who upgraded.
        // ════════════════════════════════════════════════
        if (version < 22) step('V22 strip volcengine webSearch', () => {
          if (!Array.isArray(state.providers)) return;
          state.providers = (state.providers as Array<Record<string, unknown>>).map((p) => {
            if (p.id !== 'volcengine') return p;
            const caps = p.capabilities as Record<string, unknown> | undefined;
            if (!caps || !('webSearch' in caps)) return p;
            const { webSearch: _webSearch, ...rest } = caps;
            void _webSearch;
            return { ...p, capabilities: Object.keys(rest).length > 0 ? rest : undefined };
          });
        });

        // ════════════════════════════════════════════════
        // V21: One-shot trim pass on stored baseUrl/apiKey for providers and
        // auxiliary services. Existing users who accidentally pasted URLs with
        // trailing whitespace would otherwise keep hitting 404s — fetch encodes
        // the space to %20 and corrupts the path (e.g. /%20/v1/chat/completions).
        // Silent backfill: addProvider/updateProvider/setAuxiliary* now trim on
        // write, so this branch only cleans up data stored before the fix.
        // ════════════════════════════════════════════════
        if (version < 21) step('V21 baseUrl/apiKey trim', () => {
          if (Array.isArray(state.providers)) {
            state.providers = (state.providers as Array<Record<string, unknown>>).map((p) => ({
              ...p,
              baseUrl: typeof p.baseUrl === 'string' ? p.baseUrl.trim() : p.baseUrl,
              apiKey: typeof p.apiKey === 'string' ? p.apiKey.trim() : p.apiKey,
            }));
          }
          const aux = state.auxiliaryServices as Record<string, Record<string, unknown> | undefined> | undefined;
          if (aux?.webSearch) {
            aux.webSearch = {
              ...aux.webSearch,
              baseUrl: typeof aux.webSearch.baseUrl === 'string' ? aux.webSearch.baseUrl.trim() : aux.webSearch.baseUrl,
              apiKey: typeof aux.webSearch.apiKey === 'string' ? aux.webSearch.apiKey.trim() : aux.webSearch.apiKey,
            };
          }
          if (aux?.imageGen) {
            aux.imageGen = {
              ...aux.imageGen,
              baseUrl: typeof aux.imageGen.baseUrl === 'string' ? aux.imageGen.baseUrl.trim() : aux.imageGen.baseUrl,
              apiKey: typeof aux.imageGen.apiKey === 'string' ? aux.imageGen.apiKey.trim() : aux.imageGen.apiKey,
            };
          }
        });

        // ════════════════════════════════════════════════
        // V20: Drafts onboarding flag — add draftsOnboardingShown to soul
        // (defaults to false so existing users also see the onboarding once
        // when their first draft appears).
        // ════════════════════════════════════════════════
        if (version < 20) step('V20 draftsOnboardingShown', () => {
          const soul = (state.soul as Record<string, unknown> | undefined) ?? {
            proactivity: 'companion',
          };
          if (soul.draftsOnboardingShown === undefined) {
            soul.draftsOnboardingShown = false;
          }
          state.soul = soul;
        });

        // ════════════════════════════════════════════════
        // V19: Soul personality — add proactivity preset
        // (shy / companion / butler). Default 'companion' for existing users
        // so the companion guidance prompt governs self-evolution behavior.
        // Additive — no data transform needed.
        // ════════════════════════════════════════════════
        if (version < 19) step('V19 soul default', () => {
          if (state.soul === undefined) {
            state.soul = { proactivity: 'companion', draftsOnboardingShown: false };
          }
        });

        // ════════════════════════════════════════════════
        // V18: Content safety settings (scanner feature flag + bypass list).
        // Additive — defaults installed if missing.
        // ════════════════════════════════════════════════
        if (version < 18) step('V18 safety defaults', () => {
          if (state.safety === undefined) {
            state.safety = { enableContentGuard: true, bypass: [] };
          }
        });

        // ════════════════════════════════════════════════
        // V17: API keys moved to the encrypted secret store.
        // Actual data move happens asynchronously in bootstrapSecrets
        // (migrate can't await Tauri IPC); this branch only bumps the
        // version marker so the next persist-save will strip the
        // plaintext via the new partialize.
        // ════════════════════════════════════════════════
        if (version < 17) step('V17 secret store marker', () => {
          void state;
        });

        // ════════════════════════════════════════════════
        // V16: Agent max turns — added optional agentMaxTurns
        // (undefined = unlimited; replaces hardcoded default of 20)
        // ════════════════════════════════════════════════
        if (version < 16) step('V16 agentMaxTurns', () => {
          // Optional additive field; no data transform needed.
          // Old users get undefined → unlimited (looser than previous 20).
          void state;
        });

        // ════════════════════════════════════════════════
        // V15: Soul personality — add soulInitialized flag
        // ════════════════════════════════════════════════
        if (version < 15) step('V15 soulInitialized', () => {
          if (state.soulInitialized === undefined) {
            state.soulInitialized = false;
          }
        });

        // ════════════════════════════════════════════════
        // V14: Provider V2 migration
        // ════════════════════════════════════════════════
        if (version < 14) step('V14 provider V2', () => {
          const oldApiKeys = (state.apiKeys as Record<string, string>) ?? {};
          const oldCustomServices = (state.customServices as CustomService[]) ?? [];
          const oldProvider = (state.provider as string) ?? 'qiniu';
          const oldModel = (state.model as string) ?? '';
          const oldCustomModel = (state.customModel as string) ?? '';
          const oldBaseUrl = (state.baseUrl as string) ?? '';
          const oldApiFormat = (state.apiFormat as string) ?? 'openai-compatible';

          // Build providers[] from PROVIDER_CONFIGS + old state
          const builtinIds = Object.keys(PROVIDER_CONFIGS).filter(
            id => id !== 'local' && id !== 'custom'
          ) as LLMProvider[];

          const providers: ProviderInstance[] = builtinIds.map((id, index) => {
            const config = PROVIDER_CONFIGS[id];
            const hasKey = !!oldApiKeys[id];
            const isActive = id === oldProvider;
            return {
              id,
              source: 'builtin' as const,
              name: config.name,
              // Enable if: has API key, or is the currently active provider
              enabled: hasKey || isActive,
              apiFormat: config.format,
              // If this is the active provider and user had a custom baseUrl, use it
              baseUrl: (isActive && oldBaseUrl) ? oldBaseUrl : config.baseUrl,
              apiKey: oldApiKeys[id] ?? '',
              models: config.models.map(m => ({ id: m.id, label: m.label })),
              capabilities: config.capabilities,
              status: 'unchecked' as const,
              sortOrder: index,
            };
          });

          // Migrate custom services to custom providers
          for (const svc of oldCustomServices) {
            providers.push({
              id: svc.id,
              source: 'custom' as const,
              name: svc.name,
              enabled: state.activeCustomServiceId === svc.id,
              apiFormat: svc.apiFormat,
              baseUrl: svc.baseUrl,
              apiKey: svc.apiKey,
              models: [{ id: svc.model, label: svc.model }],
              status: 'unchecked' as const,
              sortOrder: providers.length,
            });
          }

          // If old provider was 'custom' but not a saved custom service, create one
          if (oldProvider === 'custom' && !state.activeCustomServiceId && oldBaseUrl) {
            const customId = 'migrated_custom';
            providers.push({
              id: customId,
              source: 'custom' as const,
              name: '自定义 API (迁移)',
              enabled: true,
              apiFormat: oldApiFormat as ApiFormat,
              baseUrl: oldBaseUrl,
              apiKey: oldApiKeys.custom ?? '',
              models: oldCustomModel ? [{ id: oldCustomModel, label: oldCustomModel }] : [],
              status: 'unchecked' as const,
              sortOrder: providers.length,
            });
          }

          // If old provider was 'local', create a custom provider for it
          if (oldProvider === 'local' && oldBaseUrl) {
            const localId = 'migrated_local';
            providers.push({
              id: localId,
              source: 'custom' as const,
              name: '本地模型 (迁移)',
              enabled: true,
              apiFormat: oldApiFormat as ApiFormat,
              baseUrl: oldBaseUrl,
              apiKey: oldApiKeys.local ?? '',
              models: oldCustomModel ? [{ id: oldCustomModel, label: oldCustomModel }] : [],
              status: 'unchecked' as const,
              sortOrder: providers.length,
            });
          }

          state.providers = providers;

          // Build activeModel
          let activeProviderId = oldProvider;
          let activeModelId = oldModel;

          // Handle custom service activation
          if (state.activeCustomServiceId) {
            activeProviderId = state.activeCustomServiceId as string;
            const svc = oldCustomServices.find(cs => cs.id === activeProviderId);
            activeModelId = svc?.model ?? oldCustomModel ?? oldModel;
          } else if (oldProvider === 'custom' && !state.activeCustomServiceId && oldBaseUrl) {
            activeProviderId = 'migrated_custom';
            activeModelId = oldCustomModel || oldModel;
          } else if (oldProvider === 'local') {
            activeProviderId = 'migrated_local';
            activeModelId = oldCustomModel || oldModel;
          } else if (oldModel === '__custom__' || oldProvider === 'ollama') {
            activeModelId = oldCustomModel || '';
          }

          state.activeModel = { providerId: activeProviderId, modelId: activeModelId };
          state.recentModels = [];
          state.favoriteModels = [];

          // Build auxiliaryServices
          const auxWebSearch = state.webSearchApiKey ? {
            provider: (state.webSearchProvider ?? 'brave') as WebSearchProviderType,
            apiKey: (state.webSearchApiKey ?? '') as string,
            baseUrl: (state.webSearchBaseUrl ?? '') as string,
          } : undefined;

          const auxImageGen = state.imageGenApiKey ? {
            baseUrl: (state.imageGenBaseUrl ?? '') as string,
            apiKey: (state.imageGenApiKey ?? '') as string,
            model: (state.imageGenModel ?? 'dall-e-3') as string,
          } : undefined;

          state.auxiliaryServices = {
            ...(auxWebSearch ? { webSearch: auxWebSearch } : {}),
            ...(auxImageGen ? { imageGen: auxImageGen } : {}),
          };

          // Clean up old fields
          delete state.provider;
          delete state.apiFormat;
          delete state.model;
          delete state.customModel;
          delete state.apiKeys;
          delete state.baseUrl;
          delete state.customServices;
          delete state.activeCustomServiceId;
          delete state.imageGenApiKey;
          delete state.imageGenBaseUrl;
          delete state.imageGenModel;
          delete state.useBuiltinWebSearch;
          delete state.webSearchProvider;
          delete state.webSearchApiKey;
          delete state.webSearchBaseUrl;
        });

        // ════════════════════════════════════════════════
        // Pre-V14 migrations (keep for upgrade chains)
        // ════════════════════════════════════════════════
        if (version < 13) step('V13 ollama model', () => {
          if (state.provider === 'ollama' && state.model !== '__custom__') {
            state.model = '__custom__';
          }
        });
        if (version < 12) step('V12 permissionMode default', () => {
          if (state.permissionMode === undefined) state.permissionMode = 'default';
        });
        if (version < 11) step('V11 maxOutputTokens bump', () => {
          if (state.maxOutputTokens === 8192) {
            state.maxOutputTokens = 32768;
          }
        });
        if (version < 10) step('V10 apiKeys map', () => {
          const oldKey = state.apiKey as string | undefined;
          const currentProvider = (state.provider as string) || 'qiniu';
          if (oldKey) {
            state.apiKeys = { [currentProvider]: oldKey };
          } else {
            state.apiKeys = {};
          }
          delete state.apiKey;
        });
        if (version < 9) step('V9 customServices', () => {
          if (state.customServices === undefined) state.customServices = [];
          if (state.activeCustomServiceId === undefined) state.activeCustomServiceId = null;
        });
        if (version < 8) step('V8 skillRegistry', () => {
          if (state.skillRegistry === undefined) state.skillRegistry = '';
        });
        if (version < 7) step('V7 disabledSkills defaults', () => {
          state.disabledSkills = [
            'alert-sop', 'algorithmic-art', 'brand-guidelines', 'canvas-design',
            'claude-api', 'create-agent', 'doc-coauthoring', 'docx',
            'frontend-design', 'infographic', 'internal-comms', 'pdf',
            'pptx', 'slack-gif-creator', 'theme-factory', 'web-artifacts-builder',
            'webapp-testing', 'xlsx',
          ];
        });
        if (version < 6) step('V6 allowSkillCommands', () => {
          if (state.allowSkillCommands === undefined) state.allowSkillCommands = true;
        });
        if (version < 5) step('V5 computerUseEnabled', () => {
          if (state.computerUseEnabled === undefined) state.computerUseEnabled = false;
        });
        if (version < 4) step('V4 behaviorSensorEnabled', () => {
          if (state.behaviorSensorEnabled === undefined) state.behaviorSensorEnabled = false;
        });
        if (version < 3) step('V3 network isolation', () => {
          if (state.networkIsolationEnabled === undefined) state.networkIsolationEnabled = false;
          if (state.networkWhitelist === undefined) state.networkWhitelist = [];
          if (state.allowPrivateNetworks === undefined) state.allowPrivateNetworks = true;
        });
        if (version < 2) step('V2 user profile', () => {
          if (state.userNickname === undefined) state.userNickname = '';
          if (state.userAvatar === undefined) state.userAvatar = '';
          if (state.guideShown === undefined) state.guideShown = false;
        });
        if (version === 0) step('V0 mcp migration + zhipu fix', () => {
          // Cross-store migration: mcpServers → abu-mcp-store
          const mcpServers = state.mcpServers as
            | { name: string; command?: string; args?: string[]; url?: string;
                enabled?: boolean; transport?: string; env?: Record<string, string>;
                headers?: Record<string, string>; timeout?: number }[]
            | undefined;
          if (Array.isArray(mcpServers) && mcpServers.length > 0) {
            try {
              const mcpRaw = localStorage.getItem('abu-mcp-store');
              const mcpParsed = mcpRaw ? JSON.parse(mcpRaw) : { state: { servers: {} } };
              const existingServers = mcpParsed?.state?.servers ?? {};
              for (const srv of mcpServers) {
                if (srv.name && !existingServers[srv.name]) {
                  existingServers[srv.name] = {
                    config: { ...srv, enabled: srv.enabled ?? true },
                    status: 'disconnected',
                    tools: [],
                  };
                }
              }
              mcpParsed.state = { ...mcpParsed.state, servers: existingServers };
              localStorage.setItem('abu-mcp-store', JSON.stringify(mcpParsed));
            } catch { /* ignore */ }
          }
          delete state.mcpServers;

          if (state.provider === 'zhipu' && state.baseUrl === 'https://open.bigmodel.cn/api/paas') {
            state.baseUrl = 'https://open.bigmodel.cn/api/paas/v4';
          }

          if (state.disabledSkills === undefined) state.disabledSkills = [];
          if (state.disabledAgents === undefined) state.disabledAgents = [];
          if (state.sandboxEnabled === undefined) state.sandboxEnabled = true;
          if (state.closeAction === undefined) state.closeAction = 'ask';
          if (state.lastUpdateCheck === undefined) state.lastUpdateCheck = 0;
        });

        // ════════════════════════════════════════════════
        // V41: image generation becomes an independent configuration
        // (`imageGeneration.backends`), decoupled from chat providers/models
        // (design doc §3.1, "C-a"). Placed LAST on purpose: it reads
        // `auxiliaryServices.imageGen`, which the V14 branch above materializes
        // from the legacy flat fields for ≤13 users — so this must run after V14
        // (branches run in descending version order, V14 sits above this point).
        // If the old isolated form was configured (has a baseUrl/model), migrate
        // it into a single backend (vendor 'custom') and make it default, then
        // clear the old field. Additive/lossless: never-configured users get an
        // empty backends list. Inline try/catch (mirrors the `step()` helper).
        // ════════════════════════════════════════════════
        if (version < 41) {
          try {
            const existing = state.imageGeneration as { backends?: unknown; defaultId?: string } | undefined;
            const imageGeneration: { backends: Array<Record<string, unknown>>; defaultId?: string } = {
              backends: Array.isArray(existing?.backends) ? existing.backends as Array<Record<string, unknown>> : [],
              defaultId: existing?.defaultId,
            };

            const aux = state.auxiliaryServices as Record<string, Record<string, unknown> | undefined> | undefined;
            const legacy = aux?.imageGen;
            const legacyBaseUrl = typeof legacy?.baseUrl === 'string' ? legacy.baseUrl.trim() : '';
            const legacyModel = typeof legacy?.model === 'string' ? legacy.model.trim() : '';
            if (legacy && (legacyBaseUrl || legacyModel)) {
              const id = Date.now().toString(36) + Math.random().toString(36).substring(2, 8);
              imageGeneration.backends.push({
                id,
                name: '图片生成（迁移）',
                // Infer the vendor from the legacy baseUrl (finding F5) so a
                // migrated Volcengine/SiliconFlow/Zhipu backend gets its
                // vendor-specific size floor/mapper applied immediately,
                // instead of silently falling back to the openai/custom
                // shape until the user re-saves the backend.
                vendor: resolveImageVendor(legacyBaseUrl),
                baseUrl: legacyBaseUrl,
                apiKey: typeof legacy.apiKey === 'string' ? legacy.apiKey : '',
                model: legacyModel,
              });
              imageGeneration.defaultId = id;
              // The apiKey above may already be '' if it had been stripped to the
              // encrypted secret store (post-V17 users) — bootstrapSecrets bridges
              // the real value from the legacy `aux:imageGen` secret (self-healing
              // across launches; this marker is just a fast-path hint).
              state.pendingImageGenSecretBridge = id;
              if (aux) delete aux.imageGen;
            }

            state.imageGeneration = imageGeneration;
          } catch (err) {
            console.error('[settingsStore] migration step "V41 imageGeneration independent config (C-a)" failed:', err);
          }
        }

        // V53: one conservative browser permission model, after existing migrations.
        if (version < 53) state.browserPermissionConfigV2 = migrateBrowserPermissionConfig(state);

        // V54: the appearance follows the system, once, for every existing store. The V42 step
        // wrote 'light' into every store, so a stored value does not tell a choice from that
        // write. A choice made after this step is kept: the step runs only below 54. It sits
        // last because the V42 step above writes 'light' for stores older than 42. The blocking
        // script in index.html paints by the same rule before this store has loaded.
        if (version < 54) state.theme = 'system';

        // V55: apply these models' published image capabilities once. Declarations
        // saved from V55 onward remain authoritative. Other models keep their
        // shared provider declarations.
        if (version < 55 && Array.isArray(state.providers)) {
          for (const provider of state.providers as ProviderInstance[]) {
            if (!provider || !Array.isArray(provider.models)) continue;
            for (const model of provider.models) {
              if (!model || typeof model.id !== 'string') continue;
              const vision = resolveModelVisionUpdate(model.id);
              if (vision === undefined) continue;
              const declared = model.declaredCapabilities?.supportsImages
                ?? provider.declaredCapabilities?.supportsImages;
              if (typeof declared !== 'boolean' || declared === vision) continue;
              model.declaredCapabilities = { ...model.declaredCapabilities, supportsImages: vision };
            }
          }
        }

        // V56: the image-generation watermark became a setting; it was the API default (on) before.
        // Only an unset value is filled in, so a choice saved from V56 onward is kept.
        if (version < 56) {
          const ig = state.imageGeneration as { watermark?: boolean } | undefined;
          if (ig && typeof ig === 'object' && ig.watermark === undefined) ig.watermark = true;
        }
        if (version < 57 && !Array.isArray(state.pendingMemoryAudit)) state.pendingMemoryAudit = [];
        return state;
      },
      partialize: (state) => ({
        // V2 provider fields — apiKey is stripped once bootstrapSecrets has
        // confirmed the encrypted store is healthy. Until then we fall back
        // to Phase 2 behavior (plaintext in localStorage) so a broken secret
        // backend can't cause silent data loss on save.
        providers: persistApiKeyPlaintextFallback
          ? userOwnedProviders(state.providers)
          : userOwnedProviders(state.providers).map((p) => ({ ...p, apiKey: '' })),
        activeModel: state.activeModel,
        recentModels: state.recentModels,
        favoriteModels: state.favoriteModels,
        auxiliaryServices: persistApiKeyPlaintextFallback
          ? state.auxiliaryServices
          : {
              ...(state.auxiliaryServices.webSearch && {
                webSearch: { ...state.auxiliaryServices.webSearch, apiKey: '' },
              }),
              ...(state.auxiliaryServices.imageGen && {
                imageGen: { ...state.auxiliaryServices.imageGen, apiKey: '' },
              }),
            },
        imageGeneration: persistApiKeyPlaintextFallback
          ? state.imageGeneration
          : {
              ...state.imageGeneration,
              backends: state.imageGeneration.backends.map((b) => ({ ...b, apiKey: '' })),
            },
        // Persisted so a failed first-launch secret bridge retries next launch
        // (cleared only once bootstrapSecrets confirms the setSecret succeeded).
        pendingImageGenSecretBridge: state.pendingImageGenSecretBridge,
        // General settings
        theme: state.theme,
        language: state.language,
        labs: state.labs,
        agentMaxTurns: state.agentMaxTurns,
        maxOutputTokens: state.maxOutputTokens,
        contextWindowSize: state.contextWindowSize,
        sidebarCollapsed: state.sidebarCollapsed,
        rightPanelCollapsed: state.rightPanelCollapsed,
        disabledSkills: state.disabledSkills,
        disabledAgents: state.disabledAgents,
        sandboxEnabled: state.sandboxEnabled,
        networkIsolationEnabled: state.networkIsolationEnabled,
        networkWhitelist: state.networkWhitelist,
        allowPrivateNetworks: state.allowPrivateNetworks,
        closeAction: state.closeAction,
        composerEnterBehavior: state.composerEnterBehavior,
        lastUpdateCheck: state.lastUpdateCheck,
        userNickname: state.userNickname,
        userAvatar: state.userAvatar,
        guideShown: state.guideShown,
        behaviorSensorEnabled: state.behaviorSensorEnabled,
        telemetryOptOut: state.telemetryOptOut,
        browserPermissionConfigV2: state.browserPermissionConfigV2,
        browserSitePermissions: state.browserSitePermissions,
        browserSiteGrantViaEmbed: state.browserSiteGrantViaEmbed,
        browserOperationPolicy: state.browserOperationPolicy,
        allowUnattendedBrowser: state.allowUnattendedBrowser,
        imChannel: state.imChannel,
        browserConfigRevisions: state.browserConfigRevisions,
        computerUseEnabled: state.computerUseEnabled,
        preventSleep: state.preventSleep,
        allowSkillCommands: state.allowSkillCommands,
        soulInitialized: state.soulInitialized,
        skillRegistry: state.skillRegistry,
        permissionMode: state.permissionMode,
        soul: state.soul,
        safety: state.safety,
        hasRunSensitiveAudit_v015: state.hasRunSensitiveAudit_v015,
        pendingMemoryAudit: state.pendingMemoryAudit,
        hasAcknowledgedDisclaimer: state.hasAcknowledgedDisclaimer,
        defaultAgentAutonomy: state.defaultAgentAutonomy,
        petPosition: state.petPosition,
        dndMode: state.dndMode,
        petOpen: state.petOpen,
      }),
      merge: (persisted, current) => ({
        ...current, ...(persisted as Partial<SettingsState>),
        browserPermissionConfigV2: persisted && typeof persisted === 'object'
          ? migrateBrowserPermissionConfig({ ...persisted, browserPermissionConfigV2: (persisted as Partial<SettingsState>).browserPermissionConfigV2 ?? {} })
          : current.browserPermissionConfigV2,
      }),
      onRehydrateStorage: () => trackHydration((state, error) => {
        if (error || !state) return;
        // Initialize i18n module with persisted language setting
        if (state.language) {
          initLanguage(state.language);
        }
        // Validate active model points to a usable provider. Managed providers
        // are not registered yet; `markManagedProvidersReady()` finishes the job.
        reconcileActiveProvider(state, { managedProvidersReady: false });
        // Defense in depth against a malformed browserOperationPolicy that
        // reached storage without going through `migrate` (hand-edited
        // localStorage, a future bug writing a partial object, ...) — the
        // `migrate` branch above only runs when crossing the v47 boundary,
        // so an already-v47 store with a corrupted policy would otherwise
        // never get fixed up. Clamps any missing/invalid row to the
        // strictest state, and reads the pre-v47 two-column shape as well
        // (see `normalizeBrowserOperationPolicy`'s doc comment); a
        // well-formed policy passes through unchanged.
        state.browserOperationPolicy = normalizeBrowserOperationPolicy(state.browserOperationPolicy);
        state.allowUnattendedBrowser = state.allowUnattendedBrowser === true;
        // Same defense in depth for the counters that order those two fields:
        // a hand-edited or partially-written map must not freeze a field by
        // claiming a revision nothing can beat.
        state.browserConfigRevisions = readBrowserConfigRevisions(state);
        // Force reset ephemeral UI state
        state.showSettings = false;
        state.activeSystemTab = 'usage';
        state.activeAutomationTab = 'schedule';
        state.activeExtensionsTab = 'plugins';
        state.extensionsSearchQueries = emptyExtensionsSearchQueries();
        state.pendingExtensionsSource = null;
        state.installingItem = null;
        state.viewMode = 'chat';
        state.updateDownloadProgress = null;
        state.updateInstalling = false;
        state.updateRestarting = false;
        state.updateRestartError = null;
        state.updateDownloadError = null;
        state.accountLoginOpen = false;
        rememberHydratedBrowserConfig(state);
        // Main owns the runtime gate. Restore it only from persisted user
        // settings; Computer Use tools are never allowed to enable themselves.
        syncComputerUseGate(state.computerUseEnabled);
      }),
    }
  )
);

/**
 * Hydrate API keys from the encrypted secret store into the in-memory settings
 * state, and backfill any plaintext legacy keys (still present in state from
 * localStorage rehydration) into the secret store. Called once after Zustand
 * rehydration completes, typically from `App.tsx`.
 *
 * Flow on each launch:
 *   1. Read every known key from the encrypted store in parallel.
 *   2. For any provider / aux service where the in-memory state carries a
 *      non-empty apiKey but the store does not, write it to the store
 *      (this is the legacy-to-encrypted migration path; happens exactly
 *      once per user on upgrade from 0.11 / Phase 2).
 *   3. For every key the store returned, overwrite the in-memory apiKey
 *      so the store is the source of truth.
 *   4. If steps 1-3 all succeeded, flip
 *      `persistApiKeyPlaintextFallback` to false so subsequent persist
 *      saves strip apiKey from localStorage.
 *
 * Any failure (Tauri IPC down, secrets file corrupted, etc.) leaves the
 * fallback flag at true, so localStorage keeps plaintext and no data is
 * lost. The next healthy launch retries the migration and eventually
 * strips the plaintext.
 */
export async function bootstrapSecrets(): Promise<void> {
  const state = useSettingsStore.getState();

  type Fetch =
    | { kind: 'provider'; providerId: string; value: string | null }
    | { kind: 'webSearch'; value: string | null }
    | { kind: 'imageGen'; value: string | null }
    | { kind: 'imageGenBackend'; backendId: string; value: string | null };

  const tasks: Promise<Fetch>[] = [];
  const ownProviders = userOwnedProviders(state.providers);

  for (const p of ownProviders) {
    tasks.push(
      getSecret(SECRET_KEYS.provider(p.id)).then(
        (value) => ({ kind: 'provider', providerId: p.id, value } as Fetch),
      ),
    );
  }
  tasks.push(
    getSecret(SECRET_KEYS.auxWebSearch).then(
      (value) => ({ kind: 'webSearch', value } as Fetch),
    ),
  );
  tasks.push(
    getSecret(SECRET_KEYS.auxImageGen).then(
      (value) => ({ kind: 'imageGen', value } as Fetch),
    ),
  );
  for (const b of state.imageGeneration.backends) {
    tasks.push(
      getSecret(SECRET_KEYS.imageGenBackend(b.id)).then(
        (value) => ({ kind: 'imageGenBackend', backendId: b.id, value } as Fetch),
      ),
    );
  }

  let results: Fetch[];
  try {
    results = await Promise.all(tasks);
  } catch (err) {
    console.warn('[secrets] bootstrap read failed, staying in plaintext-fallback mode:', err);
    return;
  }

  const providerUpdates = new Map<string, string>();
  const imageGenBackendUpdates = new Map<string, string>();
  let webSearchSecret: string | null = null;
  let imageGenSecret: string | null = null;
  for (const r of results) {
    if (r.kind === 'provider' && r.value) providerUpdates.set(r.providerId, r.value);
    else if (r.kind === 'webSearch') webSearchSecret = r.value;
    else if (r.kind === 'imageGen') imageGenSecret = r.value;
    else if (r.kind === 'imageGenBackend' && r.value) imageGenBackendUpdates.set(r.backendId, r.value);
  }

  // Backfill: state has plaintext key but encrypted store doesn't.
  // Happens on first 0.12 launch for users whose keys came from 0.11 or
  // Phase 2 if some provider was never edited (write-through never fired).
  const backfills: Promise<void>[] = [];
  for (const p of ownProviders) {
    const plain = p.apiKey?.trim() ?? '';
    if (plain.length > 0 && !providerUpdates.has(p.id)) {
      backfills.push(setSecret(SECRET_KEYS.provider(p.id), plain));
    }
  }
  if (!webSearchSecret) {
    const plain = state.auxiliaryServices.webSearch?.apiKey?.trim() ?? '';
    if (plain.length > 0) backfills.push(setSecret(SECRET_KEYS.auxWebSearch, plain));
  }
  if (!imageGenSecret) {
    const plain = state.auxiliaryServices.imageGen?.apiKey?.trim() ?? '';
    if (plain.length > 0) backfills.push(setSecret(SECRET_KEYS.auxImageGen, plain));
  }
  for (const b of state.imageGeneration.backends) {
    const plain = b.apiKey?.trim() ?? '';
    if (plain.length > 0 && !imageGenBackendUpdates.has(b.id)) {
      backfills.push(setSecret(SECRET_KEYS.imageGenBackend(b.id), plain));
    }
  }

  // One-shot bridge: the V41 migration may have just created a backend from
  // the legacy `auxiliaryServices.imageGen` form, but its own apiKey field
  // could already be '' if the plaintext had been stripped to the old
  // `aux:imageGen` encrypted secret before migration ran. If so, and the
  // backend has no secret of its own yet, carry the legacy secret over to
  // the backend's new `imagegen:<id>` key so the key survives the upgrade.
  const bridgeBackendId = state.pendingImageGenSecretBridge;
  // Whether the backend already had its own secret before we'd even attempt
  // the bridge (either a fresh fetch above, or a plaintext backfill queued
  // in the loop above) — if so the bridge is moot and the marker can clear
  // regardless of whether `imageGenSecret` resolved this launch.
  const bridgeBackendAlreadyHasOwnSecret = !!bridgeBackendId && imageGenBackendUpdates.has(bridgeBackendId);
  // Finding F2: `imageGenSecret` can be `null` on a transient decrypt
  // failure (not a thrown error), in which case the bridge condition below
  // is false and the bridge never runs. Track that explicitly — the marker
  // must only clear once the bridge has actually copied the key over (and
  // that copy round-tripped), never just because *some* backfill succeeded.
  let bridgeAttempted = false;
  if (bridgeBackendId && imageGenSecret && !bridgeBackendAlreadyHasOwnSecret) {
    bridgeAttempted = true;
    imageGenBackendUpdates.set(bridgeBackendId, imageGenSecret);
    backfills.push(setSecret(SECRET_KEYS.imageGenBackend(bridgeBackendId), imageGenSecret));
  }

  let backfillOk = true;
  if (backfills.length > 0) {
    try {
      await Promise.all(backfills);
      console.log(`[secrets] migrated ${backfills.length} legacy plaintext key(s) to encrypted store`);
    } catch (err) {
      backfillOk = false;
      console.warn('[secrets] backfill failed, staying in plaintext-fallback mode:', err);
    }
  }

  // Finding F2: the marker must survive whenever the bridge still has real
  // work left to do — i.e. there's a pending backend that doesn't yet have
  // its own secret AND the bridge either didn't get a chance to run this
  // launch (`imageGenSecret` was null — a transient decrypt failure, not a
  // thrown error) or it did run but its `setSecret` write failed
  // (`!backfillOk`). Only clear it once the backend already has its own
  // secret, or the bridge actually ran and round-tripped cleanly.
  const bridgeSettled =
    !bridgeBackendId || bridgeBackendAlreadyHasOwnSecret || (bridgeAttempted && backfillOk);

  // Query the set of keys the backend couldn't decrypt (macOS hardware
  // change scenario). Failure here is non-fatal; we just end up with an
  // empty list and the UI skips the "please re-enter" hints.
  let failedSecretKeys: string[] = [];
  try {
    failedSecretKeys = await listFailedSecrets();
    if (failedSecretKeys.length > 0) {
      console.warn('[secrets] decrypt failed for keys:', failedSecretKeys);
    }
  } catch (err) {
    console.warn('[secrets] listFailedSecrets failed:', err);
  }

  // Apply hydration — overwrite in-memory apiKey only when we fetched a
  // non-null value from the store (backfilled keys already match in-memory).
  useSettingsStore.setState((s) => {
    const providers = s.providers.map((p) => {
      // A stored secret belongs to a user-owned provider even when a managed
      // one carries the same id.
      const fetched = p.source === 'managed' ? undefined : providerUpdates.get(p.id);
      return fetched ? { ...p, apiKey: fetched } : p;
    });

    const auxiliaryServices = { ...s.auxiliaryServices };
    if (webSearchSecret && auxiliaryServices.webSearch) {
      auxiliaryServices.webSearch = { ...auxiliaryServices.webSearch, apiKey: webSearchSecret };
    }
    if (imageGenSecret && auxiliaryServices.imageGen) {
      auxiliaryServices.imageGen = { ...auxiliaryServices.imageGen, apiKey: imageGenSecret };
    }

    const backends = s.imageGeneration.backends.map((b) => {
      const fetched = imageGenBackendUpdates.get(b.id);
      return fetched ? { ...b, apiKey: fetched } : b;
    });

    return {
      providers,
      auxiliaryServices,
      imageGeneration: { ...s.imageGeneration, backends },
      failedSecretKeys,
      // Clear the bridge marker only once it's actually settled (F2): the
      // backend already had its own secret, or the bridge ran this launch
      // and its `setSecret` round-tripped cleanly. A transient
      // `imageGenSecret === null` decrypt failure (bridge never attempted)
      // must NOT clear the marker just because unrelated backfills
      // succeeded — otherwise the migrated backend's key is orphaned forever
      // (version is already 41, so V41 never re-runs to reset the marker).
      pendingImageGenSecretBridge: bridgeSettled ? undefined : s.pendingImageGenSecretBridge,
    };
  });

  // Flip the gate only if everything round-tripped cleanly. Subsequent
  // persist saves will now strip apiKey from localStorage.
  if (backfillOk) {
    persistApiKeyPlaintextFallback = false;
  }

  // Best-effort orphan sweep: `imagegen:<id>` entries whose backend no longer
  // exists. removeImageGenBackend deletes its own secret, but historical V41
  // re-runs (each minting a fresh random backend id and bridging the legacy
  // key onto it) left the previous ids' secrets behind unreferencable — the
  // ids are random, so no future state can ever point at them again. Scoped
  // strictly to the `imagegen:` namespace; `aux:imageGen` is deliberately
  // kept (it's the bridge source, and the only key an app-version rollback
  // could still read). listSecrets() returns null on Windows/Linux (keyring
  // has no enumeration API) — skip there. Read backends from the live store,
  // not the `state` snapshot from before hydration.
  try {
    const allKeys = await listSecrets();
    if (Array.isArray(allKeys)) {
      // Derive the namespace prefix from SECRET_KEYS itself so a future key
      // rename can't silently detach the sweep from the keys it targets.
      const imageGenPrefix = SECRET_KEYS.imageGenBackend('');
      const live = new Set(
        useSettingsStore.getState().imageGeneration.backends.map((b) => SECRET_KEYS.imageGenBackend(b.id)),
      );
      const orphans = allKeys.filter((k) => k.startsWith(imageGenPrefix) && !live.has(k));
      if (orphans.length > 0) {
        // allSettled: one transient keyring failure must neither abort the
        // sibling deletes nor mislabel the whole sweep as failed — any
        // survivor is simply retried on the next launch.
        const outcomes = await Promise.allSettled(orphans.map((k) => deleteSecret(k)));
        const failed = orphans.filter((_, i) => outcomes[i].status === 'rejected');
        console.log(
          `[secrets] orphaned imagegen sweep: removed ${orphans.length - failed.length}/${orphans.length}`,
          failed.length > 0 ? { failed } : { removed: orphans },
        );
      }
    }
  } catch (err) {
    console.warn('[secrets] orphaned imagegen secret sweep failed (non-fatal):', err);
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== SETTINGS_STORAGE_KEY) return;
    if (event.newValue !== null) browserPermissionStorageWasPresent = true;
    const state = useSettingsStore.getState();
    if (!state.browserPermissionConfigV2) return;
    const disk = parsePersistedSettings(event.newValue);
    if (!disk) return;
    const revision = readBrowserConfigRevisions(disk.state).browserPermissionConfigV2;
    if (revision > state.browserConfigRevisions.browserPermissionConfigV2) {
      state.restoreBrowserConfigField('browserPermissionConfigV2', disk.state.browserPermissionConfigV2 ?? INVALID_BROWSER_PERMISSION_CONFIG, revision);
    }
  });
}
