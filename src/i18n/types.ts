/**
 * i18n Type Definitions
 * Provides full type safety and IDE autocompletion for translations
 */

// Type-only: keeps `stopReasonLabel` exhaustive over the stop-reason union, so
// a new SubagentStopReason member is a compile error here instead of an
// `undefined` label rendered to the leader.
import type { SubagentStopReason } from '@/types';

export type SupportedLocale = 'zh-CN' | 'en-US';
export type LanguageSetting = 'system' | SupportedLocale;

/**
 * Translation dictionary interface
 * Organized by component/feature for maintainability
 */
export interface TranslationDict {
  // Common/Shared
  common: {
    appName: string;
    appSlogan: string;
    windowTitle: string;
    version: string;
    close: string;
    cancel: string;
    confirm: string;
    save: string;
    delete: string;
    search: string;
    loading: string;
    comingSoon: string;
    retry: string;
  };

  designSystem: {
    discardTitle: string;
    discardMessage: string;
    discard: string;
    keepEditing: string;
    notifications: string;
  };

  // Error Boundary
  errorBoundary: {
    renderError: string;
    unknownError: string;
    appError: string;
    appErrorHint: string;
    refresh: string;
    messageError: string;
  };

  // Memory UI
  memory: {
    categoryPreference: string;
    categoryProject: string;
    categoryFact: string;
    categoryDecision: string;
    categoryAction: string;
    categoryConversationIndex: string;
    categoryFeedback: string;
    entryCount: string;
    sourceAutoFlush: string;
    sourceAgentExplicit: string;
    sourceUserManual: string;
    /** @deprecated v0.15+: replaced by `updatedAt` in the UI */
    recallCount: string;
    /** "更新于 {age}" */
    updatedAt: string;
    /** "陈旧" inline badge */
    staleBadge: string;
    /** Tooltip explaining what stale means */
    staleTooltip: string;
    /** Lock icon tooltip */
    privateTooltip: string;
    /** Edit dialog: private toggle label */
    privateLabel: string;
    /** Edit dialog: private toggle description */
    privateDesc: string;
    /** Description-leak hint shown when toggling private on a memory whose
     *  description appears to contain the value rather than just the topic */
    privateDescHintTitle: string;
    privateDescHintBody: string;
    privateDescCurrent: string;
    privateDescNewLabel: string;
    privateDescPlaceholder: string;
    privateDescSave: string;
    privateDescSkip: string;
    /** Onboarding audit dialog */
    auditTitle: string;
    deleteFailed: string;
    bulkDeleteFailed: string;
    clearFailed: string;
    privacyFailed: string;
    descriptionFailed: string;
    auditFailed: string;
    auditIntro: string;
    auditMarkAll: string;
    auditCancel: string;
    auditEmpty: string;
    auditPatternIdCard: string;
    auditPatternBankCard: string;
    auditPatternMobile: string;
    auditPatternEmailPassword: string;
    auditPatternSalary: string;
    deleteTitle: string;
    legacyHint: string;
    emptyHint: string;
    globalMemories: string;
    bulkCleanup: string;
    bulkExit: string;
    bulkSelected: string;
    bulkSelectAutoFlushUnused: string;
    bulkSelectUnused: string;
    bulkSelectAll: string;
    bulkClearSelection: string;
    bulkDelete: string;
    bulkConfirmTitle: string;
    bulkConfirmMessage: string;
    // Fallback topic labels for deriveTopicDescription (PersonalMemorySection)
    topicUser: string;
    topicFeedback: string;
    topicProject: string;
    topicReference: string;
    // Relative time labels for formatAge (MemoryViewModal)
    minutesAgo: string;
    hoursAgo: string;
    daysAgo: string;
    monthsAgo: string;
  };

  // Soul (personality)
  soul: {
    title: string;
    subtitle: string;
    placeholder: string;
    saving: string;
    saved: string;
    restore: string;
    restoreConfirmTitle: string;
    restoreConfirmMessage: string;
    filePath: string;
    // Proactivity preset (Task #23)
    proactivityTitle: string;
    proactivityDesc: string;
  };

  // Sidebar
  sidebar: {
    newTask: string;
    automation: string;
    scheduledTasks: string;
    triggers: string;
    /** Sidebar entry for the Extensions view (插件 / 技能 / 连接器). */
    extensions: string;
    team: string;
    recents: string;
    searchPlaceholder: string;
    noSearchResults: string;
    searchMoreResults: string;
    noSessionsYet: string;
    hideSidebar: string;
    showSidebar: string;
    editMenu: string;
    windowMenu: string;
    helpMenu: string;
    scheduled: string;
    noScheduledRuns: string;
    exportConversation: string;
    deleteConversation: string;
    conversationDeleted: string;
    undo: string;
    /** The question before a task whose record cannot be read is deleted: no undo can be offered for it. */
    deleteUnreadableTitle: string;
    /** `{name}` is the task's title. */
    deleteUnreadableMessage: string;
    /** The question before a task with running background commands is deleted. `{count}` is how many run. */
    deleteWithBackgroundCommandsTitle: string;
    /** Singular of `deleteWithBackgroundCommandsTitle`, for exactly one command. */
    deleteWithBackgroundCommandsTitleOne: string;
    deleteWithBackgroundCommandsMessage: string;
    /** Singular of `deleteWithBackgroundCommandsMessage`, for exactly one command. */
    deleteWithBackgroundCommandsMessageOne: string;
    /** Both at once: the record cannot be read and background commands run. `{name}` is the task's title. */
    deleteUnreadableWithBackgroundCommandsMessage: string;
    /** Singular of `deleteUnreadableWithBackgroundCommandsMessage`, for exactly one command. */
    deleteUnreadableWithBackgroundCommandsMessageOne: string;
    /** The notice when the background commands could not be counted or stopped: the conversation stays. */
    deleteConversationFailed: string;
    importSession: string;
    renameConversation: string;
    moreActions: string;
    viewScheduledTask: string;
    archiveRun: string;
    triggered: string;
    viewTrigger: string;
    archiveTriggerRun: string;
    help: string;
    editProfile: string;
    localMode: string;
    nickname: string;
    nicknamePlaceholder: string;
    avatar: string;
    changeAvatar: string;
    defaultNickname: string;
    resetProfile: string;
    personalMemory: string;
    personalMemoryTitle: string;
    personalMemoryDesc: string;
    personalMemoryPlaceholder: string;
    personalMemoryClearMessage: string;
    memoryGuideTitle: string;
    memoryGuidePersonalName: string;
    memoryGuidePersonalDesc: string;
    memoryGuideProjectMemoryName: string;
    memoryGuideProjectMemoryDesc: string;
    memoryGuideProjectRulesName: string;
    memoryGuideProjectRulesDesc: string;
    memoryGuideTip: string;
    todos: string;
    inbox: string;
    searchResults: string;
    searchNoResults: string;
  };

  account: {
    title: string;
    description: string;
    personalLogin: string;
    enterpriseLogin: string;
    localWithoutLogin: string;
    signIn: string;
    loginRegister: string;
    accountSettings: string;
    switchAccount: string;
    switchToEnterprise: string;
    waitingBrowser: string;
    completingLogin: string;
    cancelled: string;
    timedOut: string;
    protocolNotReady: string;
    protocolStatusUnknown: string;
    serverUnavailable: string;
    loginFailed: string;
    retry: string;
    sessionExpired: string;
    profileLoading: string;
    profileUnavailable: string;
    reloadProfile: string;
    name: string;
    email: string;
    signOut: string;
    signOutPersonal: string;
    signOutEnterprise: string;
  };

  // Todos
  todos: {
    title: string;
    newTodo: string;
    placeholder: string;
    notesPlaceholder: string;
    tabAll: string;
    tabToday: string;
    empty: string;
    addedToTodos: string;
    priorityHigh: string;
    priorityMedium: string;
    priorityLow: string;
    assigneeHuman: string;
    assigneeAgent: string;
    quickAddFromConversation: string;
    addToTodos: string;
    dueToday: string;
    dueTomorrow: string;
    sourceConversation: string;
    sourceAgent: string;
  };

  // Inbox tabs and status badges
  inboxTabs: {
    pending: string;
    all: string;
    statusAccepted: string;
    statusIgnored: string;
  };

  // Inbox
  inbox: {
    title: string;
    empty: string;
    pendingCount: string;
    agentProposed: string;
    agentConfirmation: string;
    agentResult: string;
    agentError: string;
    accept: string;
    ignore: string;
    viewResult: string;
    markDone: string;
    requestRedo: string;
    cancelTask: string;
    retry: string;
    close: string;
  };

  // Chat/Welcome
  chat: {
    branch: {
      action: string;
      creating: string;
      incomplete: string;
      title: string;
      source: string;
      sourceDeleted: string;
      sourceUnavailable: string;
      sourceInaccessible: string;
      failed: string;
      saveFailed: string;
      selectionUnavailable: string;
      historyUnavailable: string;
    };
    inputPlaceholder: string;
    inputPlaceholderBusy: string;
    inputPlaceholderWithSkill: string;
    inputPlaceholderWithAgent: string;
    inputPlaceholderMidTask: string;
    /** Send button tooltip when Enter sends. */
    sendTooltipEnterSends: string;
    /** Send button tooltip when Enter inserts a newline. `{modifier}` = ⌘ / Ctrl. */
    sendTooltipModifierSends: string;
    start: string;
    stop: string;
    welcomeTitle: string;
    welcomeSubtitle: string;
    disclaimer: string;
    thinking: string;
    dropFilesHere: string;
    pasteOrDropImages: string;
    imageAdded: string;
    removeImage: string;
    openInFinder: string;
    openInBrowser: string;
    openWithDefaultApp: string;
    openFailed: string;
    clickToPreview: string;
    clickToPreviewImage: string;
    clickToPreviewFull: string;
    openWith: string;
    openWithPreview: string;
    openWithBrowser: string;
    fileMissing: string;
    fileOversized: string;
    fileBackupFailed: string;
    cannotRevealOriginal: string;
    sources: string;
    showAllSources: string;
    collapseSources: string;
    /** Button under the file cards of a turn that presented more than four files; `{count}` is the number of cards. */
    allFilesCount: string;
    collapseFiles: string;
    /** Accessible name of a file name or path in a reply that opens the side preview; `{name}` is the file name. */
    openFileInPreview: string;
    /** Button in the middle of a folded diff; `{count}` is the number of diff lines. */
    showAllDiffLines: string;
    /** Closing line of a diff whose saved lines stop before the end of the change. */
    diffCut: string;
    /** Title of the card under a reply that lists the files the turn changed; `{count}` is the number of files. */
    changedFilesTitle: string;
    /** Title of that card when the turn changed one file; `{name}` is the file name. */
    changedFileSingleTitle: string;
    /** Status of a changed file that has no line counts. */
    changeCreated: string;
    changeModified: string;
    changeDeleted: string;
    /** Last line of the card when the turn changed more files than it lists; `{count}` is the number left out. */
    moreChangedFiles: string;
    /** Button on that card: undoes the turn's file changes. */
    undoTurn: string;
    /** Button on the card of an undone turn: puts the changes back. */
    reapplyTurn: string;
    /** Why the two buttons cannot be used while a turn of the conversation runs. */
    undoBusyHint: string;
    reapplyBusyHint: string;
    /** Title of the card of an undone turn; `{count}` is the number of files restored. */
    undoneFilesTitle: string;
    /** That title when one file was restored; `{name}` is the file name. */
    undoneFileSingleTitle: string;
    /** Mark on a file row of an undone turn that does not hold its content before the turn. */
    undoNotRestored: string;
    /** Mark on a file row whose changes were not put back. */
    reapplyNotPutBack: string;
    /** The question before a turn is undone; `{count}` is the number of files that will be restored. */
    undoConfirmTitle: string;
    undoConfirmCount: string;
    /** What undoing does to one file: a modified, a created and a deleted one. */
    undoActionWriteBefore: string;
    undoActionTrash: string;
    undoActionDelete: string;
    undoActionPutBack: string;
    /** Heading of the files undoing leaves as they are. */
    undoWontRestore: string;
    /** The question before the changes are put back; `{count}` is the number of files that will be put back. */
    reapplyConfirmTitle: string;
    reapplyConfirmCount: string;
    /** What putting back does to one file: a modified, a created and a deleted one. */
    reapplyActionWriteAfter: string;
    reapplyActionPutBack: string;
    reapplyActionTrash: string;
    /** Heading of the files putting back leaves as they are. */
    reapplyWontPutBack: string;
    /** Why a file is left as it is. */
    undoReasonByCommand: string;
    undoReasonChangedSince: string;
    reapplyReasonChangedSince: string;
    undoReasonTooLarge: string;
    undoReasonFolderGone: string;
    undoReasonNotAuthorized: string;
    undoReasonNotOnServer: string;
    undoReasonWrittenTogether: string;
    /** Notice after an undo or a put-back in which files failed; `{done}` and `{notDone}` are counts. */
    undoPartialNotice: string;
    reapplyPartialNotice: string;
    /** The question before a turn is redone: title and confirming button per entry. */
    redoRegenerateTitle: string;
    redoRegenerateConfirm: string;
    redoEditTitle: string;
    redoEditConfirm: string;
    redoRetryTitle: string;
    redoRetryConfirm: string;
    redoResendTitle: string;
    redoResendConfirm: string;
    /** `{count}` is the number of later turns the redo deletes. */
    redoLaterTurns: string;
    /** The option to restore the files of the redone turns, and the two notes under it. */
    redoRestoreFiles: string;
    redoNoPutBack: string;
    redoCommandNotRestored: string;
    userMessageShowMore: string;
    userMessageCollapse: string;
    runPending: string;
    runAccepted: string;
    runRunning: string;
    runRecovering: string;
    runFailed: string;
    runConnectionFailed: string;
    contentPolicyRejected: string;
    runInterrupted: string;
    exitSaveFailed: string;
    exitSaveWaiting: string;
    exitSaveWait: string;
    exitSaveRetry: string;
    exitSaveCancel: string;
    exitSaveForce: string;
    /** Notice under a turn the application closed on. */
    runClosedMidway: string;
    runResend: string;
    runLostToBackup: string;
    runLostToDisconnect: string;
    runLostSendAgain: string;
    copyToComposer: string;
    savedCopyNote: string;
    savedCopyTag: string;
    runRetry: string;
    /** Escape hatch on an oversize failure row — opens a new conversation carrying the text (#549). */
    newConversationAction: string;
    noModelConfigured: string;
    scrollToBottom: string;
    compressingContext: string;
    retrying: string;
    resuming: string;
    /** Notice for an approval that arrives while a window covers the conversation. */
    needsConfirmation: string;
    codeBlockExpand: string;
    codeBlockCollapse: string;
    codeBlockSaveAs: string;
    mermaidLoading: string;
    mermaidRenderError: string;
    mermaidExpand: string;
    mermaidCollapse: string;
    htmlWidgetLabel: string;
    htmlWidgetLoading: string;
    htmlWidgetRenderError: string;
    /** P3 — one-line muted row shown beneath a widget after it reports a
     *  runtime error (window.onerror / unhandledrejection), so a widget
     *  that broke mid-script doesn't just look mysteriously blank. */
    htmlWidgetErrorRow: string;
    htmlWidgetExpand: string;
    htmlWidgetCollapse: string;
    htmlWidgetFullscreen: string;
    htmlWidgetCopyCode: string;
    htmlWidgetCopied: string;
    htmlWidgetDownload: string;
    htmlWidgetViewCode: string;
    htmlWidgetViewPreview: string;
    // ── MCP Apps (connector-provided interfaces, spec io.modelcontextprotocol/ui) ──
    /** Muted line while the connector's ui:// resource is being fetched. */
    mcpAppLoading: string;
    /** Muted line under the plain tool result when the interface could not be
     *  fetched, was not an MCP App resource, or never completed its handshake. */
    mcpAppLoadFailed: string;
    /** Muted line on replay when the connector that owns the interface is
     *  offline. `{server}` is the MCP server name. */
    mcpAppNotConnected: string;
    /** Button on a collapsed placeholder past the concurrent-app cap. */
    mcpAppLoadPlaceholder: string;
    /** One-line disclosure that the resource asked for capabilities Abu does
     *  not grant (a dedicated sandbox `domain`, device `permissions`). */
    mcpAppUnsupportedMeta: string;
    /** Same line, for domains the host refused to put in the CSP.
     *  `{domains}` is a comma-separated, truncated list. */
    mcpAppIgnoredDomains: string;
    /** Suffix appended to that list when it was truncated. */
    mcpAppIgnoredDomainsMore: string;
    /** Same line, for the third-party origins the host DID put in the CSP —
     *  with `connect-src 'none'` an `img-src` origin is still an outbound
     *  channel, so who the interface may reach is worth showing.
     *  `{domains}` is a comma-separated, truncated list. */
    mcpAppAllowedDomains: string;
    /** Collapsed audit row under the tool card: the app called a tool of its
     *  own server. `{tool}` is the tool name. */
    mcpAppAuditRow: string;
    /** Label above the arguments the app passed in that audit row. */
    mcpAppAuditArgs: string;
    /** Label above the result summary in that audit row. */
    mcpAppAuditResult: string;
    /** Muted status line once the app hit the per-minute call budget. */
    mcpAppRateLimited: string;
    /** Expander title for the text the app added to the model's context. */
    mcpAppModelContext: string;
    /** Accessible label / tooltip for the button that leaves fullscreen. */
    mcpAppExitFullscreen: string;
    /** Title of the consent dialog an app-initiated `ui/open-link` must pass. */
    mcpAppOpenLinkTitle: string;
    /** Confirm button of that dialog. */
    mcpAppOpenLinkConfirm: string;
    /** Audit-row label for an `ui/open-link` attempt (whatever the outcome). */
    mcpAppAuditOpenLink: string;
    /** Audit outcome: the user agreed and the link went to the browser. */
    mcpAppOutcomeOpened: string;
    /** Audit outcome: the user said no. */
    mcpAppOutcomeDeclined: string;
    /** Audit outcome: the host refused it (bad scheme, or too long). */
    mcpAppOutcomeRejected: string;
    // show_widget inline card status rows (invalid input / cancelled call)
    widgetCardError: string;
    widgetCardCancelled: string;
    // Model selector — managed provider group
    /** Header above the user's own providers, shown when a managed provider is listed. */
    myModels: string;
    /** Tag next to a model that can see images. */
    modelCanSeeImages: string;
    /** Accessible name of a picker row that carries the tag. {model} */
    modelRowCanSeeImages: string;
    managedModelsSyncing: string;
    /** `{org}` = the managed provider's name. */
    managedProviderUnreachable: string;
    /** Button on the offline notice: switch this conversation to the user's own model. */
    useMyOwnModel: string;
    // DetailBlockView
    /** Button in the middle of a folded tool result; `{count}` is the number of lines Abu read. */
    toolResultShowAllLines: string;
    /** Same button for a result folded by characters; `{count}` is the number of characters Abu read. */
    toolResultShowAllChars: string;
    /** Line where Abu read only the start and end of a long result; `{count}` lines were left out. */
    toolResultLinesNotRead: string;
    /** Same line for characters; `{count}` characters were left out. */
    toolResultCharsNotRead: string;
    /** Line where the end of a command's output was not kept. */
    toolResultRestNotKept: string;
    /** Line where the conversation record had no room for part of a step (its end, or its images). */
    toolResultPartNotSaved: string;
    /** Under a step result whose whole text the conversation does not hold. */
    toolResultFullUnavailable: string;
    moreItems: string;
    moreRows: string;
    setupRequired: string;
    setupRequiredDesc: string;
    setupButton: string;
    // MessageBubble
    thinkingProcess: string;
    copy: string;
    edit: string;
    regenerate: string;
    feedbackPositive: string;
    feedbackNegative: string;
    saveAndResend: string;
    clickToViewFull: string;
    imagePreviewTitle: string;
    downloadImage: string;
    previousImage: string;
    nextImage: string;
    imageCounter: string;
    imageSaveDone: string;
    imageSaveFailed: string;
    imageSaveTooLarge: string;
    imageExpired: string;
    imageLoading: string;
    imageUnavailable: string;
    imageRetry: string;
    outputTokens: string;
    addAttachment: string;
    /** Composer `+` menu (添加文件 / 队员·团队 / 技能). */
    composerMenu: { open: string; addFile: string; teamOrMember: string; skill: string };
    /** Trailing tag on a plugin-contributed agent's row in the @ picker. */
    pickAgentPluginTag: string;
    // Conversation ID badge
    copyConvIdTooltip: string;
    copyConvIdCopied: string;
    // Message time / day separator
    timeJustNow: string;
    timeMinutesAgo: string;
    dayYesterday: string;
    // Source navigation bar (for scheduled/trigger conversations)
    fromScheduledTask: string;
    fromTrigger: string;
    // Scenario guide
    trySaying: string;
    scenarios: Record<string, string>;
    scenarioPlaceholders: Record<string, string>;
    scenarioPrompts: Record<string, string>;
    /** Full prompt sent on click (falls back to scenarioPrompts if absent) */
    scenarioFullPrompts: Record<string, string>;
    // Context indicator (ring + tooltip)
    contextTooltipIdle: string;
    contextTooltipCompressing: string;
    contextTooltipUsage: string;
    contextTooltipSubtitle: string;
    contextBreakdown: {
      title: string;
      systemPrompt: string;
      tools: string;
      mcp: string;
      skills: string;
      conversation: string;
      free: string;
    };
    /** An @agent delegate ran out of turns inside the main run (a sentence — the
     *  card below is for the MAIN loop's own cap). {n} = the delegate's cap. */
    maxTurnsReached: string;
    // Agent loop turn cap — the notice card the run ends with.
    maxTurns: {
      /** Card title, first time this run chain hits the cap. {n} = the cap. */
      title: string;
      /** Card title from the second consecutive cap onwards. {n} = the cap. */
      titleAgain: string;
      /** Card body, first time. */
      body: string;
      /** Card body from the second consecutive cap onwards. */
      bodyAgain: string;
      /** Primary/secondary action: resume the unfinished task. */
      continueAction: string;
      /** Button label while the previous run is being wound down. */
      continuing: string;
      /** Action: jump to the 「最大轮次」 setting. */
      adjustAction: string;
      /** Settled state left in the transcript after 「继续执行」. */
      continued: string;
      /** The user message the continue button dispatches. */
      continuePrompt: string;
      /** Toast title when continuing fails. */
      continueFailedTitle: string;
      /** Toast body when continuing fails. */
      continueFailed: string;
    };
    // Agent loop no-progress guard (model stuck emitting unparseable tool calls)
    noProgressStopped: string;
    // Agent loop semantic guard (well-formed but repetitive/meta-only calls)
    semanticLoopStopped: string;
    // Agent loop runtime status / errors + subagent result strings (P4-C)
    /** Error: no API key configured (keep the literal "API Key" substring). */
    configureApiKey: string;
    modelUnavailableLabel: string;
    modelUnavailableToast: string;
    modelUnavailableInTask: string;
    modelUnavailableReasonProviderRemoved: string;
    modelUnavailableReasonProviderDisabled: string;
    modelUnavailableReasonModelRemoved: string;
    /** Skill requires tools that aren't currently available. {missing} */
    skillMissingTools: string;
    /** Enterprise AI gateway unreachable while resolving a dispatch's credentials. */
    gatewayUnreachable: string;
    /** A managed provider's request failed at the network level (error bubble). `{org}` = its name. */
    managedProviderUnreachableInTask: string;
    /** The organization withdrew the model a conversation is bound to. `{model}` = its label. */
    managedModelRevokedToast: string;
    managedModelRevokedInTask: string;
    /** Sidecar process exited mid-task, leaving the turn for the user to retry. */
    sidecarInterrupted: string;
    /** Recovery could not prove the run state, so execution stopped to avoid a duplicate replay. */
    sidecarUnavailable: string;
    /** The turn was too big for the shell→sidecar channel; the only way forward is a new conversation (#549). */
    payloadTooLarge: string;
    /**
     * This conversation's history could not be read from disk, so the run never
     * started (#549). One sentence for every surface: the reason line next to
     * 「发送失败」 and 「重试」 in the chat row, the text an IM reply wraps in
     * `imChannel.errorReply`, and the text an automation's run log quotes. It
     * names what happened and carries no instruction.
     */
    historyUnavailable: string;
    /** The chat page of a task whose record is on disk and cannot be read, above 「重试」. */
    recordUnreadable: string;
    /**
     * The sidecar never reached `running`, so the message was never sent (#549).
     * The chat row says 「发送失败」 and offers Retry instead of this sentence;
     * it is the durable `runError` and the text headless dispatchers log.
     */
    sidecarNotReady: string;
    /**
     * How an unattended run's failure reads where the run itself is the only
     * record — today the file watcher's hidden conversation (#549). Takes the
     * run's own reason as `{error}`.
     */
    automationRunFailed: string;
    messageSaveFailed: string;
    /** Closing assistant message when the run stopped itself after consecutive browser-authorization refusals. */
    browserDeniedAbort: string;
    attachmentDuringRun: string;
    conversationBusy: string;
    /** Model likely doesn't support image/vision input. */
    visionUnsupported: string;
    /** Ollama returned 403 Forbidden (CORS origin restriction). */
    ollamaForbidden: string;
    /** Provider account balance/resource-package exhausted. */
    insufficientBalance: string;
    /** Streamed-inline notice while compacting an oversized context (includes markdown; ends with a paragraph break so the retried reply starts its own paragraph). */
    /** Latest user message cannot fit within the model's safe context budget. */
    contextInputTooLarge: string;
    /** System prompt and tool definitions leave no safe room for user input; also used when the request is still too long after the conversation was condensed. */
    contextFixedTooLarge: string;
    /** Same as contextFixedTooLarge, plus where to raise the length on a local server. {service} */
    contextFixedTooLargeLocal: string;
    /** The model failed to send an operation even after one quiet rewrite. */
    malformedToolCall: string;
    /** A local model server gave no first output within its 10-minute wait; nothing retries it. */
    localServerNoFirstResponse: string;
    /** Conversation-title fallback used in task notifications. */
    notificationTaskFallback: string;
    /** Error after repeated output-token-limit hits (multi-line). {limit} */
    outputLimitError: string;
    /** Tool-update notice header (injected into the conversation as a message). */
    toolsUpdatedHeader: string;
    /** Tool-update notice: added tools. {tools} */
    toolsAdded: string;
    /** Tool-update notice: removed tools. {tools} */
    toolsRemoved: string;
    /** Tool-update notice footer. */
    toolsUpdatedFooter: string;
    /** Composer rejected an out-of-scope direct PDF attachment. {name} */
    unsupportedDocumentAttachment: string;
    /** Composer is still admitting pasted/dropped/picked attachments. */
    attachmentAdmissionPending: string;
    /** Composer has an in-flight initial send for this draft. */
    sendAlreadyPending: string;
    /** Toast after a direct instruction was queued for a running team member. */
    memberInstructionSent: string;
    /** Composer failed to admit an attachment. */
    attachmentInvalidFileName: string;
    attachmentAdmissionFailed: string;
    /** Accessible name for the skill/agent suggestion listbox. */
    composerSuggestions: string;
    suggestionSectionTeams: string;
    suggestionSectionAgents: string;
    suggestionSectionSkills: string;
    /** Subagent (subagentLoop.ts) result/status strings. */
    subagent: {
      /** Subagent task was cancelled. */
      taskCancelled: string;
      /** User content wrapping a direct instruction to a running team member. */
      memberInstruction: string;
      /** Abort reason attached when the stall watchdog stops a hand-off. */
      stalledStopped: string;
      /** Output repeatedly hit the token limit; result may be incomplete. */
      outputLimitIncomplete: string;
      /** Subagent stopped: repeated incomplete tool calls / truncated output. */
      stoppedIncomplete: string;
      /** A tool call was cancelled. */
      cancelled: string;
      /** A tool call was blocked by a hook. */
      hookBlocked: string;
      /** Subagent produced no content. */
      noContent: string;
      /** Delegated images need a vision-capable target model. */
      delegatedVisionUnsupported: string;
      /** Delegated documents need a target model with document blocks. */
      delegatedDocumentUnsupported: string;
      /** Delegated attachment metadata exceeded the safe request envelope. */
      delegatedMediaLimitExceeded: string;
      /** Delegated-media envelope failed structural validation. */
      delegatedMediaInvalid: string;
      /** Required MCP tools are unavailable before delegation. {agentName} {requirements} {servers} */
      mcpRequiredUnavailable: string;
      /** Agent tools frontmatter contains non-string entries. {agentName} {positions} */
      invalidToolDeclarations: string;
      /** Agent tools frontmatter is not an array. {agentName} */
      invalidToolsField: string;
      /** Agent tools frontmatter contains blank entries. {agentName} {positions} */
      invalidEmptyToolDeclarations: string;
      /** Agent disallowed-tools frontmatter contains non-string entries. {agentName} {positions} */
      invalidDisallowedToolDeclarations: string;
      /** Agent disallowed-tools frontmatter is not an array. {agentName} */
      invalidDisallowedToolsField: string;
      /** Agent disallowed-tools frontmatter contains blank entries. {agentName} {positions} */
      invalidEmptyDisallowedToolDeclarations: string;
    };
    // Work-process status line / fold label (Codex-style). {duration} = e.g. "1m 4s".
    // working/workingFor = in-run divider (ticking); workedFor = settled fold header.
    working: string;
    workingFor: string;
    workedFor: string;
    stoppedAfter: string;
    // Usage chip
    usageChipInput: string;
    usageChipOutput: string;
    usageChipCache: string;
    usageChipRequests: string;
    usageChipSubtitle: string;
    /** Fallback when the API failed with an empty/opaque body (no error details). */
    errorEmptyBody: string;
    /** Hint appended to not_found errors: check endpoint URL / model capabilities. */
    errorNotFoundHint: string;
    // Compact boundary divider
    // Conversation chapter rail (left-hand tick scale)
    chapters: {
      railLabel: string;
      openList: string;
      sessionStart: string;
      jumpTo: string;
    };
    compactDivider: {
      compressing: string;
      failed: string;
      compacted: string;
      compactedManual: string;
      noSummary: string;
      // Accessible names of the row's toggle only
      expand: string;
      collapse: string;
    };
    // The conversation header's list of background commands
    backgroundCommands: {
      /** {count} */
      running: string;
      /** Singular of `running`, for exactly one command. */
      runningOne: string;
      /** {count} */
      total: string;
      /** Singular of `total`, for exactly one command. */
      totalOne: string;
      statusRunning: string;
      statusStopping: string;
      statusCompleted: string;
      /** {code} */
      statusFailedWithCode: string;
      statusFailed: string;
      statusStopped: string;
      /** {count} */
      finished: string;
      clear: string;
      stop: string;
      confirmStop: string;
      stopFailed: string;
      outputDropped: string;
      noOutput: string;
      /** {duration} */
      runningFor: string;
      /** {duration} */
      took: string;
      /** {s} */
      durationSeconds: string;
      /** {m}, {s} */
      durationMinutes: string;
      /** {h}, {m} */
      durationHours: string;
      /** The list's top line when opening it could not read the commands; the last list stays below. */
      loadFailed: string;
      retry: string;
    };
    // /compact slash command toasts
    compactCommand: {
      done: string;
      tooFew: string;
      failed: string;
    };
    /** Goal mode: /goal command feedback, goal bar, round marker, event cards. */
    goal: {
      /** Usage hint for /goal. */
      commandUsage: string;
      noGoal: string;
      notAvailable: string;
      emptyObjective: string;
      /** {objective} */
      alreadyExists: string;
      /** {objective} */
      created: string;
      edited: string;
      paused: string;
      resumed: string;
      cleared: string;
      /** {phase} */
      cannotChange: string;
      /** Resume was refused because the goal reached the hard cap on automatic rounds. */
      roundsExhausted: string;
      staleRevision: string;
      /** {objective} {phase} {rounds} {maxRounds} */
      status: string;
      phaseActive: string;
      phasePaused: string;
      phaseBlocked: string;
      phaseComplete: string;
      /** Goal bar: status word while the app keeps working on the goal. */
      barActive: string;
      /** Status word whenever the app is not working on an unfinished goal by itself. */
      barPaused: string;
      /** Status word for a goal that stopped and needs the user. */
      barBlocked: string;
      /** After the objective: a run failed and another starts by itself. {minutes} */
      barRetry: string;
      /** Hover detail on a goal that paused because a run failed. */
      stoppedRunError: string;
      blockedNoProgress: string;
      blockedRoundLimit: string;
      blockedTeamLimit: string;
      blockedDispatchFailed: string;
      /** {reason} */
      blockedModel: string;
      actionPause: string;
      actionResume: string;
      actionEdit: string;
      actionClear: string;
      actionSave: string;
      actionCancel: string;
      editPlaceholder: string;
      /** Shown inline in the goal bar when saving an edited cloud goal fails. {reason} */
      editSaveFailed: string;
      clearConfirmTitle: string;
      clearConfirmBody: string;
      /** Asked when /goal names a new objective while another goal is unfinished. */
      replaceConfirmTitle: string;
      /** {objective} = the unfinished goal */
      replaceConfirmBody: string;
      actionReplace: string;
      /** Marker in the transcript where the app continued the goal by itself. */
      roundMarker: string;
      /** Suffix on a round marker whose run was stopped before it finished. */
      roundInterrupted: string;
      /** Suffix on a round marker whose run failed. */
      roundFailed: string;
      /** OS notification when the round driver stops a goal. {objective} */
      notifyBlockedTitle: string;
      notifyRetrying: string;
      /** Shown on the max-turns card instead of Continue while goal mode drives the rounds. */
      maxTurnsAutoContinue: string;
    };
  };

  // Share (conversation export / import)
  share: {
    exportDialogTitle: string;
    loading: string;
    visibleToOthers: string;
    hiddenFromOthers: string;
    itemMessages: string;
    itemToolCalls: string;
    itemAiGenerated: string;
    itemUserFiles: string;
    itemCredentials: string;
    redactionTitle: string;
    redactionCount: string;
    noRedaction: string;
    previewTitle: string;
    previewEmpty: string;
    statsMessages: string;
    statsAttachments: string;
    statsSize: string;
    cancel: string;
    exportBtn: string;
    exportError: string;
    tierStandard: string;
    tierNote: string;
    // Sidebar badge shown on imported conversations
    importedBadge: string;
    importedBadgeWithDate: string;
  };

  // Status Bar
  status: {
    thinking: string;
  };

  // Task Block
  task: {
    processing: string;
    completed: string;
    stopped: string;
    createdFile: string;
    createdFiles: string;
    modifiedFile: string;
    modifiedFiles: string;
    readFile: string;
    readFiles: string;
    executedCommand: string;
    executedCommands: string;
    calledTool: string;
    calledTools: string;
    presentedFiles: string;
    usedSkill: string;
    usedSkills: string;
    thoughtFor: string;
    /** Settled header of a thinking-only block whose duration was not saved */
    thinkingDone: string;
    /** Live header of a block: the kind of work its latest running step does */
    nowReadingFile: string;
    nowModifyingFile: string;
    nowCreatingFile: string;
    nowRunningCommand: string;
    nowSearching: string;
    nowUsingSkill: string;
    nowDelegating: string;
    nowPresentingFiles: string;
    nowCallingTool: string;
    executedIn: string;
    result: string;
    retryAction: string;
    errorOccurred: string;
    delegatedTo: string;
    agentProcessing: string;
    // Step type labels
    typeRead: string;
    typeWrite: string;
    typeCreate: string;
    typeScript: string;
    typeSkill: string;
    typeDelegate: string;
    typeTool: string;
    typeSearch: string;
    input: string;
    output: string;
    done: string;
    running: string;
    /** Shown in tool-call detail when the task was aborted mid-execution */
    cancelled: string;
    /** Tool-row labels of background commands. {command} in runInBackground is the model's
     *  plain-language purpose; the other two are fixed sentences with no placeholder */
    runInBackground: string;
    readBackgroundCommandOutput: string;
    stopBackgroundCommand: string;
    /** A command step the model gave no usable purpose for: a generic sentence, never the command */
    commandFallback: string;
    commandFallbackBackground: string;
    /** Step titles of connector tools; {server} is the connector's name */
    connectorStep: string;
    connectorBrowser: string;
    /** A tool with no plain name of its own */
    toolFallback: string;
    /** Tool views: command, file read, search, directory and web page results */
    exitCode: string;
    commandEnded: string;
    errorOutput: string;
    noOutput: string;
    outputPending: string;
    readAllLines: string;
    readLineRange: string;
    searchSummary: string;
    searchCapped: string;
    searchNoMatches: string;
    searchGroupCount: string;
    foundFiles: string;
    directoryEntries: string;
    directoryEmpty: string;
    webBodyTruncated: string;
    /** Tool-row label of http_fetch; {url} is the address without its scheme */
    fetchPage: string;
  };

  // Notice menubar summaries (noticeMenubarStore.ts)
  noticeMenubar: {
    meetingPrep: string;
    permissionRequest: string;
    userInputNeeded: string;
    agentError: string;
    scheduleFired: string;
    taskComplete: string;
    skillProposalOffer: string;
    skillDraftReady: string;
    skillPatch: string;
    stuckDetection: string;
    imInbound: string;
    contextResume: string;
    deepFocusEnter: string;
    deepFocusExit: string;
  };

  // OS / in-app notification titles (channels.ts)
  noticeTitle: {
    taskComplete: string;
    agentError: string;
    scheduleFired: string;
    permissionRequest: string;
    userInputNeeded: string;
    meetingPrep: string;
    skillProposalOffer: string;
    skillDraftReady: string;
    imInbound: string;
    updateAvailable: string;
    stuckDetection: string;
  };

  // Scratchpad entry titles (scratchpadStore.ts)
  scratchpad: {
    /** "Content extraction" (no file) */
    extractionTitle: string;
    /** "{file} - Content extraction" — use format() with {file} */
    extractionTitleFile: string;
    /** "Analysis" (no file) */
    analysisTitle: string;
    /** "{file} - Analysis" */
    analysisTitleFile: string;
    /** "Search: {query}" — use format() with {query} */
    searchTitle: string;
    /** "Search results" (no query) */
    searchResultsTitle: string;
    /** "Summary" (no file) */
    summaryTitle: string;
    /** "{file} - Summary" */
    summaryTitleFile: string;
    /** "Preview" (no file) */
    previewTitle: string;
    /** "{file} - Preview" */
    previewTitleFile: string;
    /** "Result" (fallback) */
    resultTitle: string;
  };

  // Chat/conversation defaults (chatStore.ts, fileWatcher.ts)
  chatDefaults: {
    /** Default title for a new conversation shown in the sidebar */
    newConversationTitle: string;
    /** File-watcher conversation title: "[Watching] {file} - {time}" */
    watcherConversationTitle: string;
  };

  // Batch Progress (run_agent_batch live UI)
  batch: {
    /** "并行执行 {n} 个子任务" */
    runningTitle: string;
    /** "停止" */
    stopButton: string;
    /** "第{n}轮" */
    turnLabel: string;
    /** "✓ {n} 个子任务完成" — completion summary */
    completionSummary: string;
    /** "⚠ {done} 个完成，{failed} 个失败" */
    completionWithErrors: string;
    /** Mixed terminal summary. {summary} */
    mixedSummary: string;
    /** Persisted summary unavailable/partial. */
    unknownSummary: string;
    /** Fallback row title. */
    taskFallback: string;
    /** Unknown task status. */
    statusUnknown: string;
    /** Open child agent task row accessible label. */
    openTaskLabel: string;
    /** Fold header aggregate for child agents. {total} {summary} */
    foldBatchAggregate: string;
    batchStatusSucceededCount: string;
    batchStatusFailedCount: string;
    batchStatusStoppedCount: string;
    batchStatusIncompleteCount: string;
    batchStatusRunningCount: string;
    batchStatusUnknownCount: string;
    /** "展开" */
    expand: string;
    /** "收起" */
    collapse: string;
    /** "{n} 个工具" */
    toolCount: string;
    /** "{n} tokens" */
    tokenCount: string;
  };

  /**
   * The unattended browser run report card (U7).
   *
   * Rendered from a FROZEN snapshot stored on the message, but localized at
   * render time from the machine codes in it — so a report written while the
   * app was in Chinese reads correctly after the user switches to English.
   *
   * `reason.*` and `step.*` are two renderings of ONE taxonomy
   * (`BrowserDenialReasonCode`): a short label for the blocked-actions list,
   * and the actionable instruction for the "what to do now" list. They are not
   * a second vocabulary — a code with no entry in both is a compile error.
   */
  browserRunReport: {
    /** Card title. */
    title: string;
    /** Outcome badge. */
    outcome: {
      completed: string;
      /** Delivered, but the gate refused at least one state-changing action. */
      completedWithRefusals: string;
      /** Hit the turn cap — possibly incomplete. */
      incomplete: string;
      /** Stopped itself after repeated refusals (U4). */
      abortedDenials: string;
      aborted: string;
      error: string;
      noProgress: string;
    };
    /** Prominent line when the master switch blocked everything. */
    masterSwitchOff: string;
    /** "完成 {total} 个浏览器动作，{failed} 个失败" */
    actionsSummary: string;
    /** "完成 {total} 个浏览器动作" */
    actionsSummaryClean: string;
    /** No action got through at all. */
    noActions: string;
    /**
     * "运行了 {count} 次脚本" — how many of the actions were page SCRIPTS.
     * Shown only when > 0; automatic-task scripting is off unless the user
     * opted in (2026-09-04 ruling), so this line is the run saying out loud
     * that code executed inside a logged-in session.
     */
    scriptRuns: string;
    sitesTitle: string;
    /** "{actions} 次动作 · {failures} 次失败" */
    siteCounts: string;
    /** "{actions} 次动作" */
    siteCountsClean: string;
    /** "另有 {count} 个站点" */
    moreSites: string;
    deniedTitle: string;
    /** "{count} 次" */
    occurrenceCount: string;
    problemsTitle: string;
    /** "另有 {count} 类问题" */
    moreProblems: string;
    approvalsTitle: string;
    /** "批准 {approved} 次 · 拒绝 {declined} 次" */
    approvalsSummary: string;
    /** "{count} 次没人回复" */
    approvalsTimeout: string;
    /** "{count} 次没能送达" */
    approvalsUnreachable: string;
    /** "最后一次决定 {time}" */
    approvalsLastDecision: string;
    /** "{count} 次被页面拦住（验证码 / 频率限制等）" */
    blockedPages: string;
    nextStepsTitle: string;
    /** Section header over the files this run downloaded (T6 / R-1). */
    artifactsTitle: string;
    /** "另有 {count} 个文件未列出" */
    moreArtifacts: string;
    /** Tooltip on an artifact row — click opens it in the preview panel. */
    artifactOpenHint: string;
    /** Label of the reveal-in-folder button on an artifact row. */
    artifactReveal: string;
    /** Short label per denial reason code. */
    reason: {
      masterSwitchOff: string;
      siteDenied: string;
      highRiskSite: string;
      policyDenied: string;
      enterprisePolicyDenied: string;
      capabilityDenied: string;
      originUnverified: string;
      loginRequired: string;
      siteNotAllowed: string;
      approvalRefused: string;
      userCancelled: string;
    };
    /** The actionable instruction per next-step code. */
    step: {
      enableMasterSwitch: string;
      allowSite: string;
      unblockSite: string;
      doHighRiskYourself: string;
      signInThenRerun: string;
      relaxPolicy: string;
      raiseCapability: string;
      answerApproval: string;
      runWhileWatching: string;
    };
    /** Human wording for `classifyBrowserToolError`'s closed class set. */
    errorClass: {
      timeout: string;
      notConnected: string;
      notFound: string;
      locatorAmbiguous: string;
      aborted: string;
      unknownError: string;
    };
  };

  /**
   * The one-line summary an unattended run sends to its OWN IM channel,
   * whatever way it ended (F7). Codes → sentences; the codes themselves are
   * what the run records, so a language switch re-words history instead of
   * freezing one locale into it.
   *
   * The denial reasons and next steps it quotes come from `browserRunReport`
   * above — one table, both surfaces.
   */
  unattendedRun: {
    outcome: {
      succeeded: string;
      /** Delivered, but something was refused / failed / ran out of turns. */
      partial: string;
      /** Nothing got through the gate. */
      blocked: string;
      /** Nothing was even attempted — the master switch is off. */
      notRun: string;
      failed: string;
      stopped: string;
      noProgress: string;
    };
    /** "{label}：{detail}" */
    summaryWithDetail: string;
    /** "{reason}（{origins}）" */
    detailWithOrigins: string;
    /** "{failed}/{total} 个浏览器动作失败" */
    detailActionsFailed: string;
    /** Nothing was refused and nothing failed, yet there is no answer. */
    detailNothingDelivered: string;
    /**
     * The run ran out of turns but still delivered. The card carries this in
     * its `incomplete` badge; IM has no badge, so it needs the sentence — and
     * it must not be `detailNothingDelivered`, which the answer printed right
     * below it would contradict.
     */
    detailTurnLimit: string;
    /**
     * The built-in browser had not connected when the run's tool roster was
     * frozen, so the run never had browser tools (issue #389). Not a gate
     * refusal — nothing was decided, the tools were simply absent.
     */
    detailBrowserToolsNotReady: string;
    /** "接下来：{step}" — second line, only when there is something to do. */
    nextStep: string;
    /**
     * "产物：{name}（{size}）· {path}" — one line per file the run downloaded.
     * Name, size and location; never the file itself (T6 / R-1).
     */
    artifactLine: string;
  };

  // Settings Modal
  settings: {
    browserResourceGrantBrowse: string;
    browserResourceGrantUpload: string;
    browserResourceGrantScript: string;
    browserRequestOnce: string;
    browserDownloadsCompleted: string;
    browserDownloadsUnavailable: string;
    browserDownloadsUnknown: string;
    browserResourceAlwaysAllow: string;
    browserBrowseDesc: string;
    browserBrowseLabel: string;
    browserConfigInvalid: string;
    browserDefaultAllowDesc: string;
    browserDownloadsChecking: string;
    browserDownloadsClearSearch: string;
    browserDownloadsDesc: string;
    browserDownloadsEmpty: string;
    browserDownloadsEntryDesc: string;
    browserDownloadsLoading: string;
    browserDownloadsNoResults: string;
    browserDownloadsOmitted: string;
    browserDownloadsOpenFileLabel: string;
    browserDownloadsOpenTaskLabel: string;
    browserDownloadsPartialRead: string;
    browserDownloadsReadAgain: string;
    browserDownloadsReadFailed: string;
    browserDownloadsReveal: string;
    browserDownloadsRevealLabel: string;
    browserDownloadsSearchLabel: string;
    browserDownloadsSearchPlaceholder: string;
    browserDownloadsTaskUnavailable: string;
    browserDownloadsTitle: string;
    browserInherit: string;
    browserPermissionsSharedDesc: string;
    browserPermissionsTitle: string;
    browserScriptActionDesc: string;
    browserSiteAccess: string;
    browserSiteAccessBlock: string;
    browserSiteAddHint: string;
    browserSiteAddTitle: string;
    browserSiteAllowBrowse: string;
    browserSiteAlreadyAdded: string;
    browserSiteCustom: string;
    browserSiteCustomTitle: string;
    browserSiteDefaultState: string;
    browserSiteDeleteButton: string;
    browserSiteDeleteLabel: string;
    browserSiteDeleteMessage: string;
    browserSiteDeleteTitle: string;
    browserSitePermsAddCredentials: string;
    browserSitePermsEffectiveOrigin: string;
    browserSitePermsSave: string;
    browserSiteRuleConflict: string;
    browserSiteRulesDesc: string;
    browserSiteRulesFootnote: string;
    browserSiteRulesSummary: string;
    browserSiteUnblockOnSave: string;
    browserUploadActionDesc: string;
    browserEmbeddedScope: string;
    title: string;
    apiConfig: string;
    modelSelect: string;
    advanced: string;
    pressEscToClose: string;
    // API Section
    providerAnthropic: string;
    providerOpenAI: string;
    providerLocal: string;
    apiProtocol: string;
    openaiCompatible: string;
    anthropicCompatible: string;
    openaiCompatibleDesc: string;
    anthropicCompatibleDesc: string;
    apiUrl: string;
    apiUrlHint: string;
    apiUrlDesc: string;
    apiKey: string;
    apiKeyPlaceholder: string;
    apiKeyDesc: string;
    apiKeyDecryptFailed: string;
    apiKeySaveFailed: string;
    clearAllKeys: string;
    clearAllKeysConfirm: string;
    clearAllKeysDone: string;
    secretShow: string;
    secretHide: string;
    // Model Section
    customModelOption: string;
    customModelName: string;
    customModelPlaceholder: string;
    customModelDesc: string;
    currentModel: string;
    // Advanced Section
    baseUrl: string;
    baseUrlPlaceholder: string;
    billingPaygo: string;
    billingPaygoBeijing: string;
    billingCoding: string;
    billingTokenPlan: string;
    billingAgent: string;
    bailianBillingKeyHint: string;
    configPlan: string;
    viewDocs: string;
    selectModel: string;
    customModel: string;
    // Custom services
    builtinProviders: string;
    myCustomServices: string;
    otherProviders: string;
    saveCurrentConfig: string;
    updateConfig: string;
    deleteConfig: string;
    saveServiceName: string;
    saveServicePlaceholder: string;
    saveServiceConfirm: string;
    saveServiceCancel: string;
    deleteServiceConfirm: string;
    serviceNameRequired: string;
    // Language
    language: string;
    followSystem: string;
    // Image Generation — independent backend list (design doc §3.1, "C-a")
    imageGenVendor: string;
    imageGenVendorAuto: string;
    imageGenVendorOpenAI: string;
    imageGenVendorVolcengine: string;
    imageGenVendorSiliconFlow: string;
    imageGenVendorZhipu: string;
    imageGenApiKey: string;
    imageGenApiKeyPlaceholder: string;
    imageGenBaseUrl: string;
    imageGenBaseUrlPlaceholder: string;
    /** Inline warning under the baseUrl input when it points at Volcengine's
     *  chat endpoint (/api/coding/) instead of the image endpoint. {url} */
    imageGenChatEndpointWarning: string;
    imageGenModel: string;
    imageGenModelPlaceholder: string;
    imageGenBackendName: string;
    imageGenBackendNamePlaceholder: string;
    imageGenAddBackend: string;
    imageGenEditBackend: string;
    imageGenNoBackends: string;
    imageGenNoBackendsHint: string;
    imageGenWatermark: string;
    imageGenWatermarkDesc: string;
    imageGenSetDefault: string;
    imageGenDefaultBadge: string;
    imageGenDeleteConfirmTitle: string;
    imageGenDeleteConfirmMessage: string;
    imageGenBackendsCount: string;
    imageGenNotConfigured: string;
    // Web Search
    webSearch: string;
    webSearchDescription: string;
    webSearchProvider: string;
    webSearchApiKey: string;
    webSearchApiKeyPlaceholder: string;
    webSearchApiKeyDesc: string;
    webSearchBaseUrl: string;
    webSearchBaseUrlPlaceholder: string;
    webSearchBaseUrlDesc: string;
    webSearchProviderBing: string;
    webSearchProviderBrave: string;
    webSearchProviderTavily: string;
    webSearchProviderSearXNG: string;
    // AI Services
    aiServices: string;
    aiServicesDescription: string;
    capabilities: string;
    capabilityChat: string;
    capabilityWebSearch: string;
    capabilityImageGen: string;
    builtinSupported: string;
    builtinNotSupported: string;
    useBuiltinSearch: string;
    useBuiltinSearchDesc: string;
    configCustomSearch: string;
    configCustomImageGen: string;
    // Sandbox
    sandbox: string;
    sandboxDescription: string;
    sandboxEnabled: string;
    sandboxDisabled: string;
    sandboxProtection: string;
    sandboxProtectionDescription: string;
    sandboxMacOSOnly: string;
    sandboxAppLayerProtection: string;
    sandboxProtectedPaths: string;
    sandboxWritablePaths: string;
    sandboxDisableWarning: string;
    // Sandbox — Windows-specific copy (restricted token + PowerShell CLM,
    // no file-path isolation; see electron/commandHost.cjs + sandbox-launcher)
    sandboxDescriptionWindows: string;
    sandboxProtectionDescriptionWindows: string;
    sandboxWindowsMechanism: string;
    sandboxWindowsScope: string;
    sandboxDisableWarningWindows: string;
    // Network isolation
    networkIsolation: string;
    networkIsolationDescription: string;
    networkIsolationDescriptionWindows: string;
    allowPrivateNetworks: string;
    networkWhitelist: string;
    networkPreset: string;
    networkCustom: string;
    // Labs (experimental features)
    labs: string;
    labsDescription: string;
    labsEmpty: string;
    labsEmptyHint: string;
    labsExpTodosInboxTitle: string;
    labsExpTodosInboxDesc: string;
    labsExpTodosInboxWhere: string;
    labsExpPetWhere: string;
    labsExpPetDesc: string;
    labsExpAppsTitle: string;
    labsExpAppsDesc: string;
    labsExpAppsWhere: string;
    // General section
    general: string;
    generalDescription: string;
    // Capability overview
    capabilityOverview: string;
    capabilitiesDescription: string;
    capabilityWebTitle: string;
    capabilityBuiltinBrowser: string;
    capabilityMyChrome: string;
    capabilityChromeWaitingForBrowser: string;
    capabilityChromeSetupHelp: string;
    capabilityChromeOpenFolder: string;
    capabilityChromeOpenExtensions: string;
    capabilityChromeNotInstalled: string;
    capabilityChromeInstalled: string;
    capabilityChromeInstallationUnknown: string;
    capabilityChromeInstallExtension: string;
    capabilityChromeGuidePage: string;
    capabilityChromeGuideIntro: string;
    capabilityChromeGuideFolder: string;
    capabilityChromeGuideDeveloper: string;
    capabilityChromeExtension: string;
    capabilityMyChromeDesc: string;
    /** The one consent clause the My Chrome page keeps: it sits on the status
     *  row while the channel is connected, in place of the footer paragraph
     *  that used to say the same thing at four times the length. */
    capabilityMyChromeScope: string;
    /** Level-1 channel cards AND the one-line subtitle under each detail
     *  page's title — the same sentence in both places, because a detail page
     *  is the card opened up. Anything longer belongs in a card below. */
    capabilityBuiltinBrowserSubtitle: string;
    capabilityMyChromeSubtitle: string;
    capabilityComputerSubtitle: string;
    browserSitePermsTitle: string;
    browserSitePermsDesc: string;
    browserSitePermsEmpty: string;
    browserSitePermsAllowed: string;
    browserSitePermsDenied: string;
    /** Option descriptions: the explanation lives where the choice is made,
     *  not behind a hover affordance. */
    browserSitePermsAllowedDesc: string;
    browserSitePermsDeniedDesc: string;
    browserSitePermsRevoke: string;
    /** F1 (2026-09-04) — the list is also an ENTRY point, not only a record of
     *  dialogs already answered. Without it, the ONLY way to reach 「始终允许」
     *  was to run the thing attended, be refused, and click the dialog — so
     *  setting up a scheduled task meant deliberately failing once first.
     *  `browserSitePermsAddInvalid` is the one rejection this row can produce
     *  on its own; a high-risk origin reuses `browserHighRiskReason`, the same
     *  sentence the confirmation dialog gives for the same refusal. */
    browserSitePermsAddLabel: string;
    browserSitePermsAddPlaceholder: string;
    browserSitePermsAddVerdictLabel: string;
    browserSitePermsAddButton: string;
    browserSitePermsAddInvalid: string;
    /** The one refusal here that is a SECURITY property, not input validation:
     *  `highRiskSites.ts` withholds a standing grant for money-movement and
     *  government origins, and the confirmation dialog already declines to
     *  offer one (`allowPersistentGrant: false`). Same reason as
     *  `commandConfirm.browserHighRiskReason`, minus its "check the page
     *  before you confirm" tail — there is nothing to confirm on this page —
     *  plus the thing the user CAN still do here. */
    browserSitePermsAddHighRisk: string;
    /** Card summary on a capability detail page: counts + the fact that the
     *  verdicts are one shared list across both browser channels. */
    browserSitePermsSummary: string;
    /** U5 authorization visibility — which sites an unattended run reaches.
     *  ORIGIN-level: a site being listed does not mean every page on it is
     *  reachable, since the high-risk classifier still refuses per call.
     *  The per-row "reachable / attended-only" pair was dropped: allowed means
     *  allowed, and the per-page refusal now lives in the option description.
     *  The high-risk tag stays — it reports the one thing the row cannot
     *  imply, that an explicitly allowed site will still ask. */
    browserHighRiskTag: string;
    /** Row tag: this 「始终允许」 was minted through the merged prompt a page's
     *  embedded regions get, so it is SCOPED — valid only inside the embedded
     *  regions of the page it was given on, whoever is watching. Used when the
     *  stored grant does not say which page that was (a pre-v51 mark). */
    browserViaEmbedTag: string;
    /** {@link browserViaEmbedTag} when the page IS known — `{page}` is that
     *  page's address, or {@link browserViaEmbedTagPageMore}. */
    browserViaEmbedTagOnPage: string;
    /** The `{page}` of {@link browserViaEmbedTagOnPage} when the same region was
     *  granted on several pages: the first address plus how many others. */
    browserViaEmbedTagPageMore: string;
    /** `title` for both tags — what the scope covers, what it does not, and how
     *  to promote it to an ordinary standing grant. */
    browserViaEmbedTagHint: string;
    browserUnattendedReachSummary: string;
    browserUnattendedReachNone: string;
    browserUnattendedReachOff: string;
    // Operation-class three-state policy + unattended master switch (batch-二
    // 「无人值守授权闭环」T1). ONE row per class since the 2026-09-04 ruling
    // collapsed the attended/automatic columns — the two column headings that
    // used to live here have no surface left to name.
    browserOpPolicyTitle: string;
    browserOpPolicyDesc: string;
    browserOpClassReadOnly: string;
    browserOpClassInteractive: string;
    /** T5 — the fourth operation class, one row on the same card. */
    browserOpClassUpload: string;
    /** Scripting is split out into its own card: it is the one row an ordinary
     *  user should not skim past, and the only one that carries a risk
     *  warning. The class name is that card's title, so it carries a
     *  description of its own. */
    browserOpClassScripting: string;
    browserOpClassScriptingDesc: string;
    browserOpStateAllow: string;
    browserOpStateDeny: string;
    browserOpStateAsk: string;
    /** 「允许」 on the READ-ONLY row, where it is unconditional. */
    browserOpStateAllowDesc: string;
    /**
     * 「允许」 on the two rows that ACT (click/fill, run scripts), where it is
     * scoped to the sites carrying a standing 「始终允许」 verdict — a
     * 'default' site still opens a confirmation. Split from the read-only
     * wording by F8 (2026-09-05): one shared sentence 「不再询问」 was true for
     * exactly one of the three rows.
     */
    browserOpStateAllowDescSiteScoped: string;
    browserOpStateDenyDesc: string;
    /**
     * One line covering BOTH execution contexts, because one setting now
     * governs both: a dialog while the user is here, and an IM approval at
     * the channel the automation itself names when a task is running alone
     * (`core/im/approvalTarget.ts` → `askOverIm`). With no channel bound
     * there is nobody to ask and the action is refused (`no_binding`) with a
     * desktop notice — the reason the task editor's field is called
     * 结果与审批推送频道.
     */
    browserOpStateAskDesc: string;
    /** ⚠ line under the scripting select while `allow` is selected AND the
     *  automatic-tasks master switch is on — i.e. only while the risk is
     *  live. An attended script is asked about every time whatever this row
     *  says, so the switch is what makes an `allow` here mean anything. */
    browserUnattendedScriptRiskWarning: string;
    /* ── S12 生效权限预览 ─────────────────────────────────────────────
     * A row inside the operation-permission card that answers "what can Abu
     * do on this site right now?" with NO side effects. The verdict comes
     * from `evaluateBrowserGate`, the same function the real gate uses, and
     * the refusal wording is reused verbatim from `browserRunReport.reason`
     * so the pane and the morning card never disagree.
     */
    browserPreviewTitle: string;
    browserPreviewPlaceholder: string;
    /** Shown when the typed text is not an http(s) address. */
    browserPreviewInvalid: string;
    /** Column headers: the two execution contexts. */
    browserPreviewAttended: string;
    browserPreviewUnattended: string;
    /** The three verdicts a cell can carry. */
    browserPreviewAllow: string;
    browserPreviewAsk: string;
    browserPreviewDeny: string;
    /** The one-line "why" under an allow. */
    browserPreviewNoPrompt: string;
    browserPreviewAskDialog: string;
    /** Deliberately does NOT name a person: the approver is bound per task
     *  (S11), and this pane holds no global one to promise. */
    browserPreviewAskIm: string;
    /** What the preview did not check, said once. */
    /** What the preview does NOT know: it answers for the address on its own,
     *  and a real call folds in every embedded region it touches (R3-I). */
    browserPreviewCaveat: string;
    /* ── S11 自动任务配置总览 ──────────────────────────────────────── */
    browserAutomationOverviewTitle: string;
    /** "定时任务 {schedule} · 触发器 {trigger} · 消息渠道 {im}" */
    browserAutomationOverviewCounts: string;
    /** Nothing to fix — not "everything will work". */
    browserAutomationOverviewClear: string;
    /** No automation declares the browser at all. */
    browserAutomationOverviewEmpty: string;
    /** Card-level prerequisites, each one line. */
    browserAutomationMasterOff: string;
    browserAutomationNoAllowedSite: string;
    /** Per-row issue: the policy needs a confirmation and the task named
     *  nobody who could answer it. */
    browserAutomationNoApprover: string;
    /** Per-row: the automation is paused, so nothing runs either way. */
    browserAutomationPaused: string;
    /** Source tags. */
    browserAutomationSourceSchedule: string;
    browserAutomationSourceTrigger: string;
    browserAutomationSourceIm: string;
    /** The jump to that automation's own editor. */
    browserAutomationFix: string;
    /** Honest label for "we cannot tell statically whether it uses the browser". */
    browserAutomationRuntimeCheck: string;
    /* ── S18 保存反馈 ────────────────────────────────────────────────
     * Inline status for a browser authorization field, next to the control
     * that produced it. Confirmed by reading the value back out of storage —
     * never shown on the strength of a re-render.
     */
    browserSaveSaving: string;
    browserSaveSaved: string;
    /** Says what was lost AND what is now in force, because the field has
     *  already been rolled back by the time this is read. */
    browserSaveFailed: string;
    browserSaveRetry: string;
    browserAutomaticTasksTitle: string;
    browserUnattendedMasterSwitchLabel: string;
    browserUnattendedMasterSwitchDesc: string;
    /** U6 — the built-in browser can refuse an automatic action on an expired
     *  session before it happens; the Chrome-extension channel can only report
     *  it after the fact. One sentence, shown at the top of the permission card
     *  on the My Chrome page ONLY — it is advice about that channel, and the
     *  people it cannot apply to should not have to read past it. */
    browserUnattendedChannelCaveat: string;
    capabilityComputerTitle: string;
    capabilityComputerDesc: string;
    capabilityExtensionsTitle: string;
    capabilityExtensionsDesc: string;
    capabilitySkillsCount: string;
    capabilityConnectorsCount: string;
    capabilityManageSkills: string;
    capabilityManageConnectors: string;
    capabilityCheckStatus: string;
    capabilityCheckPermissions: string;
    capabilityRetry: string;
    capabilityStatusReady: string;
    capabilityStatusSetupRequired: string;
    capabilityStatusNotConnected: string;
    /** My Chrome's detail page reports the channel, not the app's readiness:
     *  what the user did was connect a browser, so that is the word. */
    capabilityStatusConnected: string;
    capabilityStatusOff: string;
    capabilityStatusUnavailable: string;
    capabilityStatusChecking: string;
    capabilityStatusNextStep: string;
    capabilityScreenRead: string;
    capabilityUIControl: string;
    capabilityPermissionGranted: string;
    capabilityPermissionMissing: string;
    capabilityPermissionUnknown: string;
    capabilityBuiltinBrowserDisconnected: string;
    capabilityBuiltinBrowserUnavailable: string;
    capabilityChromeOptional: string;
    capabilityChromeDisconnected: string;
    capabilityChromeProbeUnavailable: string;
    capabilityComputerPermissionMissing: string;
    capabilityComputerPartial: string;
    capabilityComputerAuthorize: string;
    capabilityComputerUsable: string;
    capabilityComputerSetupIntro: string;
    capabilityComputerScreenShort: string;
    capabilityComputerControlShort: string;
    capabilityComputerViewHelp: string;
    capabilityComputerSystemPermissions: string;
    capabilityComputerPermissionProgress: string;
    capabilityComputerRestartNote: string;
    capabilityComputerModel: string;
    capabilityComputerModelFull: string;
    capabilityComputerModelStructured: string;
    capabilityComputerModelUnsupported: string;
    capabilityComputerModelUnknown: string;
    capabilityComputerModelFullNote: string;
    capabilityComputerModelStructuredNote: string;
    capabilityComputerModelUnsupportedNote: string;
    capabilityComputerModelUnknownNote: string;
    capabilityBackToOverview: string;
    capabilityCheckConnection: string;
    capabilityChromeConnect: string;
    /** Accessible name of the disconnect action. The button SHOWS the short
     *  form (`capabilityChromeDisconnectShort`) because the page it sits on is
     *  already titled "My Chrome"; the long form stays as the accessible name
     *  so a screen reader still hears what is being disconnected, and it
     *  contains the visible text, as WCAG "label in name" requires. */
    capabilityChromeDisconnect: string;
    capabilityChromeDisconnectShort: string;
    capabilityChromeSetupTitle: string;
    capabilityChromeTaskNeedsSetup: string;
    capabilityChromeExperimental: string;
    capabilityChromePermissionScope: string;
    capabilityChromeServiceUnavailable: string;
    capabilityChromeExtensionDesc: string;
    capabilityChromeOpenInstaller: string;
    capabilityChromeManualTitle: string;
    capabilityChromeManualStep1: string;
    capabilityChromeManualStep2: string;
    capabilityChromeManualStep3: string;
    capabilityChromeResourceMissing: string;
    capabilityChromeOpenFailed: string;
    capabilityComputerEnable: string;
    capabilityComputerSetupTitle: string;
    /** Still the description the floating permission guide window shows; the
     *  settings page itself uses the one-line `capabilityComputerSubtitle`. */
    capabilityComputerSetupDesc: string;
    capabilityComputerTaskNeedsSetup: string;
    capabilityComputerConfirmEnable: string;
    /** The one consent clause kept on the Computer Use status row, in place of
     *  the footer paragraph. `capabilityComputerPrivacy` still carries the
     *  full statement inside the permission guide. */
    capabilityComputerReadyNote: string;
    /** See `capabilityChromeDisconnect` for why there are two of these. */
    capabilityComputerDisable: string;
    capabilityComputerDisableShort: string;
    capabilityScreenReadDesc: string;
    capabilityUIControlDesc: string;
    capabilityComputerStepScreen: string;
    capabilityComputerStepControl: string;
    capabilityComputerStepOnly: string;
    capabilityScreenReadInstruction: string;
    capabilityUIControlInstruction: string;
    capabilityOpenSystemSettings: string;
    capabilityCheckAgain: string;
    capabilityComputerAutomaticCheck: string;
    capabilityComputerMissingApp: string;
    capabilityShowAppInFinder: string;
    capabilityComputerRevealFailed: string;
    capabilityPermissionGuideAllow: string;
    capabilityPermissionGuideDone: string;
    capabilityPermissionGuideReturnToAbu: string;
    capabilityPermissionGuideDevelopmentIdentity: string;
    capabilityPermissionGuideErrorTitle: string;
    capabilityPermissionGuideTimeout: string;
    capabilityPermissionGuideRestart: string;
    capabilityPermissionGuideRestartTitle: string;
    capabilityPermissionGuideRestartDesc: string;
    capabilityReturnToTask: string;
    capabilityComputerPlatformHint: string;
    /** Guide-window only. The settings page says the same thing in one clause
     *  on its status row (`capabilityComputerReadyNote`). */
    capabilityComputerPrivacy: string;
    closeWindowBehavior: string;
    composerEnterBehavior: string;
    composerEnterBehaviorDesc: string;
    /** Global turn cap for a single run (settings › general). */
    agentMaxTurns: string;
    agentMaxTurnsDesc: string;
    /** One dropdown option. {n} = the number of turns. */
    agentMaxTurnsOption: string;
    /** Shown only when a cap of "no cap" is already in force from outside the UI. */
    agentMaxTurnsUnlimited: string;
    composerEnterSends: string;
    /** `{modifier}` = ⌘ / Ctrl. */
    composerEnterNewline: string;
    closeWindowAsk: string;
    closeWindowAskDesc: string;
    closeWindowMinimize: string;
    closeWindowMinimizeDesc: string;
    closeWindowQuit: string;
    closeWindowQuitDesc: string;
    // Behavior sensor
    behaviorSensor: string;
    behaviorSensorDesc: string;
    behaviorSensorClearData: string;
    behaviorSensorCleared: string;
    behaviorSensorPermissionDenied: string;
    behaviorSensorPermissionGuide: string;
    computerUse: string;
    computerUseDesc: string;
    computerUsePermissionDenied: string;
    computerUsePermissionGuide: string;
    preventSleep: string;
    preventSleepDesc: string;
    petEnable: string;
    petEnableDesc: string;
    appearance: string;
    appearanceLight: string;
    appearanceDark: string;
    appearanceSystem: string;
    // Permission mode
    permissionMode: string;
    permissionModeDesc: string;
    // Content Guard kill switch (Task #26)
    contentGuardTitle: string;
    contentGuardDesc: string;
    contentGuardDisableTitle: string;
    contentGuardDisableMessage: string;
    permissionModeStandard: string;
    permissionModeStandardDesc: string;
    permissionModeSmart: string;
    permissionModeSmartDesc: string;
    permissionModeAutonomous: string;
    permissionModeAutonomousDesc: string;
    // ModelConfigSection
    currentConfig: string;
    configured: string;
    notConfigured: string;
    selectProvider: string;
    selectPlaceholder: string;
    autoSaved: string;
    // Ollama
    localModelsGroup: string;
    ollamaStatus: string;
    ollamaOnline: string;
    ollamaOffline: string;
    ollamaChecking: string;
    ollamaRefreshModels: string;
    ollamaNoModels: string;
    ollamaNoModelsHint: string;
    ollamaUrlLabel: string;
    ollamaUrlHint: string;
    ollamaModelSize: string;
    // LM Studio
    lmstudioUrlLabel: string;
    lmstudioUrlHint: string;
    lmstudioOnline: string;
    lmstudioOffline: string;

    // Provider Management V2
    add: string;
    addService: string;
    editService: string;
    deleteService: string;
    serviceName: string;
    serviceNameAuto: string;
    selectProviderType: string;
    searchProvider: string;
    selectProviderFirst: string;
    localNoKeyNeeded: string;
    singleAccess: string;
    configMethodLocalPlaceholder: string;
    cloudProviders: string;
    localProviders: string;
    customProviders: string;
    /** Localized display names for select builtin providers whose
     *  PROVIDER_CONFIGS[id].name is not already brand/English (e.g. 火山引擎).
     *  Partial — only providers needing localization have an entry; callers
     *  fall back to PROVIDER_CONFIGS[id].name otherwise. */
    providerNames: Partial<Record<string, string>>;
    guide: string;
    guideGoTo: string;
    apiKeyRequired: string;
    apiKeyOptional: string;
    apiUrlPreview: string;
    fetchModels: string;
    fetchingModels: string;
    fetchModelsError: string;
    fetchModelsSuccess: string;
    addModelManually: string;
    addModel: string;
    addModelPlaceholder: string;
    useOtherModel: string;
    useOtherModelDesc: string;
    save: string;
    saveAnyway: string;
    goBackEdit: string;
    validating: string;
    validationSuccess: string;
    validationFailed: string;
    revalidate: string;
    // Managed provider card. `{org}` = the provider's name, `{count}` = model count.
    managedProviderBadge: string;
    managedStatusConnected: string;
    managedStatusSyncing: string;
    managedStatusOffline: string;
    managedStatusEmpty: string;
    managedResync: string;
    validateConnection: string;
    statusConnected: string;
    statusFailed: string;
    statusUnchecked: string;
    enabledCount: string;
    editProvider: string;
    deleteProvider: string;
    deleteProviderConfirm: string;
    noProviders: string;
    noProvidersHint: string;
    noProvidersAction: string;
    auxiliary: string;
    auxiliarySearch: string;
    auxiliaryImageGen: string;
    builtinVia: string;
    providerEnabled: string;
    providerDisabled: string;
    cancelEdit: string;
    saveChanges: string;
    customApi: string;
    customApiOpenai: string;
    customApiAnthropic: string;
    models: string;
    modelsCount: string;
    capabilitiesLabel: string;
    // Advanced config (custom/local providers)
    advancedConfig: string;
    capTools: string;
    capImages: string;
    capImagesHint: string;
    capReasoning: string;
    capRawUrl: string;
    capRawUrlHint: string;
    capEffort: string;
    effortLow: string;
    effortMedium: string;
    effortHigh: string;
    capThinkingEffort: string;
    capThinkingEffortHint: string;
    thinkingEffortDefault: string;
    /** Appended to 「默认」 when the model's default effort is known: 「（{effort}）」. {effort} */
    thinkingEffortDefaultIs: string;
    thinkingEffortOff: string;
    /** The one "on" of a model whose thinking is a plain switch. */
    thinkingEffortOn: string;
    thinkingEffortMax: string;
    capContextLength: string;
    capContextLengthHint: string;
    /** Supported context length reported by the service. {size} */
    capContextLengthDetected: string;
    /** Estimated supported context length. {size} */
    capContextLengthEstimated: string;
    capContextLengthPlaceholder: string;
    capContextLengthCurrent: string;
    capContextLengthCurrentDefault: string;
    capMaxOutput: string;
    capTokenDefault: string;
    capPerModelHint: string;
    // Model fetch status messages (ProviderCard + AddProviderModal)
    fetchModelsEmpty: string;
    fetchModelsFailed: string;
    /** 404 — the address genuinely has no model-list endpoint. */
    fetchModelsUnsupported: string;
    /** 403 — endpoint exists; this key is not allowed to list models. */
    fetchModelsForbidden: string;
    /** 401 — key missing, invalid, or expired. */
    fetchModelsUnauthorized: string;
    // Scoped search over a large fetched-models checklist (aggregator/gateway convergence)
    filterModelsPlaceholder: string;
    filterModelsNoResults: string;
    /** Counter above the fetched-model checklist: '{selected}' of '{total}' picked. */
    modelsSelectedCount: string;
    /** Shown in the counter's place while nothing is picked yet. */
    modelsPickHint: string;
    selectAllModels: string;
    clearSelectedModels: string;
    // Enterprise tab label in SystemSettingsModal
    enterpriseMode: string;
  };

  // Sandbox recovery
  sandbox: {
    writeBlocked: string;
    writeBlockedDir: string;
    writeBlockedGeneric: string;
    authorizePath: string;
    pathAuthorized: string;
    retryHint: string;
    goToSettings: string;
    authorizedPaths: string;
    authorizedPathsEmpty: string;
    revoke: string;
    appAutomationTitle: string;
    appAutomationDescription: string;
    appAutomationUseComputer: string;
    appAutomationStop: string;
    appAutomationAdvanced: string;
    appAutomationAdvancedWarning: string;
    appAutomationOpenSettings: string;
    appAutomationPending: string;
    appAutomationStarted: string;
    appAutomationEnqueued: string;
    appAutomationCompleted: string;
    appAutomationFailed: string;
    appAutomationNeedsReview: string;
    appAutomationStopped: string;
    appAutomationTargetFallback: string;
    appAutomationToolError: string;
    appAutomationContinuePrompt: string;
    appAutomationContinueFailed: string;
    appAutomationOutcomeUncertain: string;
    // Computer Use › remembered per-app grants (Settings › Security)
    computerUseGrantsTitle: string;
    computerUseGrantsDescription: string;
    computerUseGrantsEmpty: string;
    computerUseGrantsUnavailable: string;
    computerUseGrantsLoadFailed: string;
    computerUseGrantsAlwaysTitle: string;
    computerUseGrantsDeniedTitle: string;
    computerUseGrantsDeniedEmpty: string;
    computerUseGrantTierOrdinary: string;
    computerUseGrantTierApprovalRequired: string;
    computerUseGrantGrantedAt: string; // {date}
    computerUseGrantLastUsed: string; // {date}
    computerUseGrantRevoke: string;
    computerUseGrantDeny: string;
    computerUseGrantRestore: string;
    computerUseGrantsRedLines: string;
  };

  // Diagnostic
  diagnostic: {
    telemetryOptOut: string;
    telemetryOptOutDesc: string;
    title: string;
    desc: string;
    // Banner
    bannerAllPassed: string;
    bannerHasWarnings: string; // {n}
    bannerHasFailures: string; // {n}
    bannerChecking: string;
    bannerNoData: string;
    lastChecked: string; // {when}
    runAll: string;
    runAllAgain: string;
    firstRunCta: string;
    // Categories
    categoryAiServices: string;
    categoryPermissions: string;
    categoryMcp: string;
    categorySkills: string;
    categoryNetwork: string;
    categoryApp: string;
    categorySummaryAllPassed: string; // {n}
    categorySummaryMixed: string;     // {pass}, {warn}, {fail}
    categorySummaryEmpty: string;
    categoryRecheck: string;
    // Item statuses
    statusPassed: string;
    statusFailed: string;
    statusWarning: string;
    statusSkipped: string;
    statusChecking: string;
    // Item actions
    actionRecheck: string;
    actionCopyError: string;
    actionOpenAIServices: string;
    actionOpenCapabilities: string;
    actionOpenAbout: string;
    actionOpenToolbox: string;
    copiedError: string;
    // AI services check
    aiServicesNoProvider: string;
    aiServicesNoProviderHint: string;
    aiServicesNoKey: string;
    /** Probe passed but a recent real call failed — {detail} = error code. */
    aiRecentFailure: string;
    aiComputerUseModel: string;
    aiComputerUseUnsupported: string;
    aiComputerUseFull: string;
    aiComputerUseStructured: string;
    aiComputerUseUnknown: string;
    aiComputerUseToolsMissing: string;
    aiComputerUseVisionMissing: string;
    aiComputerUseUnknownReason: string;
    // Permissions check
    permAppData: string;
    permSecretStore: string;
    secretStoreUnavailable: string;
    secretStoreRoundtripFailed: string;
    secretStoreFailedKeys: string;
    secretStoreFailedKeysHint: string;
    permWorkspace: string;
    permWorkspaceAbu: string;
    permWorkspaceNoSelection: string;
    permComputerHelper: string;
    permComputerStatus: string;
    permComputerUiControl: string;
    permComputerScreenRead: string;
    computerAvailable: string;
    computerUnavailable: string;
    computerGranted: string;
    computerMissing: string;
    computerRestricted: string;
    computerHelperUnavailable: string;
    computerPermissionUnknown: string;
    computerUiControlMissing: string;
    computerScreenReadMissing: string;
    // MCP
    mcpNone: string;
    mcpNoneHint: string;
    mcpToolCount: string; // {n}
    // Skills
    skillsLoader: string;
    skillsCount: string; // {total}, {builtin}, {user}
    skillsZero: string;
    skillsLoadFailed: string;
    // Network
    networkReachability: string;
    // App
    appVersion: string;
    appLatest: string;
    appUpdateAvailable: string; // {version}
    appCheckFailed: string;
    appUpdaterUnsupported: string;
    // Internal
    checkInternalError: string;
    checkTimedOut: string;
    // Detail toggle on failed items
    detailShow: string;
    detailHide: string;
    // Error map — friendly messages + action labels
    errMap: {
      // AI service codes
      aiAuth: string;
      aiContentPolicy: string;
      aiRateLimit: string;
      aiQuotaExceeded: string;
      aiOverloaded: string;
      aiServerError: string;
      aiNetworkError: string;
      aiNetworkBlocked: string;
      aiContextTooLong: string;
      aiInvalidRequest: string;
      aiModelUnsupported: string;
      aiBudgetExceeded: string;
      aiTimeout: string;
      aiOllamaForbidden: string;
      // Permissions
      permTauriScope: string;
      permOSDenied: string;
      permDiskFull: string;
      // Network
      netTimeout: string;
      netUnreachable: string;
      netGeneric: string;
      // Action labels
      actionFixApiKey: string;
      actionSwitchModel: string;
      actionOpenAIServices: string;
      actionRetry: string;
      // Fallback
      unknown: string;
    };
    // Export
    exportTitle: string;
    exportDesc: string;
    exportButton: string;
    exportInProgress: string;
    exportFailed: string;
    exportIncludeRaw: string;
    exportIncludeRawHint: string;
    // Upload to console
    uploadButton: string;
    uploadInProgress: string;
    uploadSuccess: string;
    uploadFailed: string;
    uploadUnavailable: string;
    uploadDescriptionPlaceholder: string;
    // Success card
    successTitle: string;
    successMeta: string; // {size}, {count}, {scrubbed}
    successOpenFinder: string;
    successCopyPath: string;
    successManifest: string;
    successDismiss: string;
    pathCopied: string;
    // Manifest modal
    manifestTitle: string;
    manifestClose: string;
    // Feedback navigation prompt at bottom of DiagnosticSection
    feedbackPageHint: string;
    // Conversation picker (multi-select attach, in the feedback form)
    conversationPickerTitle: string;
    conversationPickerTriggerPlaceholder: string;
    conversationPickerSearchPlaceholder: string;
    conversationPickerEmpty: string;
    conversationPickerNoTitle: string;
    conversationPickerCurrentBadge: string;
    conversationPickerMessageCount: string; // {count}
    conversationPickerSelectedCount: string; // {count}
    conversationPickerInfoTooltip: string;
    conversationPickerTooMany: string; // {max}
    // Feedback form field label
    descriptionLabel: string;
    // Required-field validation errors (upload path)
    descriptionRequired: string;
    conversationRequired: string;
    // Screenshot upload (feedback form)
    screenshotTitle: string;
    screenshotAddHint: string;
    screenshotCount: string; // {n}
    screenshotTooMany: string;
    screenshotTooLarge: string;
    screenshotRemoveAria: string;
    // Auto-included-content hint shown above the submit button
    uploadAutoIncludedHint: string;
  };

  // Toolbox Modal
  avatarPicker: {
    chooseAvatar: string;
    chooseAvatarWithSelection: string;
    color: string;
    icon: string;
    defaultAvatar: string;
    optionLabel: string;
    icons: Record<string, string>;
    tints: Record<string, string>;
  };

  team: {
    tabMembers: string;
    tabTeams: string;
    searchPlaceholder: string;
    newTeam: string;
    editTeam: string;
    createTeamAction: string;
    teamCreated: string;
    teamSaved: string;
    teamSaveFailed: string;
    fieldName: string;
    fieldNamePlaceholder: string;
    nameTakenHint: string;
    fieldDescription: string;
    fieldDescriptionPlaceholder: string;
    fieldIntro: string;
    fieldExpertise: string;
    fieldSamplePrompts: string;
    fieldLinesHint: string;
    fieldSamplePromptsHint: string;
    detailExpertise: string;
    detailSamplePrompts: string;
    fieldMembers: string;
    fieldMembersHint: string;
    noMembersYet: string;
    createMemberNow: string;
    fieldLeaderNote: string;
    fieldLeaderNoteHint: string;
    fieldLeaderNotePlaceholder: string;
    teamRowSummary: string;
    /** Singular of `teamRowSummary`, for exactly one member. */
    teamRowSummaryOne: string;
    detailStartChat: string;
    detailUnavailable: string;
    detailLeader: string;
    detailMembers: string;
    detailNoMembers: string;
    detailPlanApproval: string;
    detailPlanApprovalOn: string;
    detailPlanApprovalOff: string;
    detailLeaderNote: string;
    detailSkills: string;
    detailSkillsHint: string;
    detailNoSkills: string;
    detailEdit: string;
    aiCreateTeamPrompt: string;
    unknownMember: string;
    /** Detail / edit row for a stored member no live agent answers to. */
    memberInvalid: string;
    memberInvalidShort: string;
    /** Primary line of an invalid row whose stored id still spells the name (`builtin:` / `plugin:`). */
    memberInvalidNamed: string;
    /** Primary line of an invalid row with no recoverable name; `{n}` is 1-based among those rows. */
    memberInvalidNumbered: string;
    /** Muted caption under an invalid row: why it is invalid. */
    memberInvalidReason: string;
    memberInvalidRemove: string;
    editInvalidMembers: string;
    teamsEmpty: string;
    teamsEmptyHint: string;
    teamsNotFound: string;
    /** Team tab "add instruction" text dropped into the composer. */
    followUpMemberAppend: string;
    confirmationStripTitle: string;
    confirmationSeparator: string;
    confirmationLeader: string;
    confirmationWriteRead: string;
    confirmationWrite: string;
    confirmationRead: string;
    confirmationCwd: string;
    confirmationOrigin: string;
    confirmationDefaultCwd: string;
    /** Shown instead of any allow button on a record that can no longer be allowed. */
    confirmationExpired: string;
    /** Allow this one call. */
    confirmationApprove: string;
    /** Allow this kind of request for the rest of the team task. */
    confirmationApproveTask: string;
    /** Allow every pending request that can be allowed for the task. */
    confirmationApproveAll: string;
    /** Heading of the list of "this task" allowances. */
    confirmationTaskRules: string;
    confirmationRevoke: string;
    confirmationReject: string;
    /** What a "this task" allowance covers, one line each. */
    confirmationScopeCommand: string;
    confirmationScopeExactCommand: string;
    confirmationScopeFileRead: string;
    confirmationScopeFileWrite: string;
    confirmationScopeBrowse: string;
    confirmationScopeUpload: string;
    confirmationScopeScript: string;
    /** The {site} of a region embedded in a page. */
    confirmationScopeEmbeddedSite: string;
    /** What a browser request does, shown in place of the tool name. */
    confirmationBrowserScript: string;
    confirmationBrowserUpload: string;
    confirmationBrowserBrowse: string;
    confirmationNotice: string;
    confirmationApprovedFollowUp: string;
    confirmationApprovedTaskFollowUp: string;
    confirmationRejectedFollowUp: string;
    /** A member the task stopped after repeated failures. */
    stoppedMemberBlocked: string;
    /** The task used its hand-off allowance. */
    stoppedRunCap: string;
    stoppedLastFailure: string;
    /** The last failure was a hand-off that did not produce its required files. */
    stoppedMissingFiles: string;
    stoppedTryAnotherWay: string;
    stoppedSkip: string;
    stoppedTryAnotherWayFollowUp: string;
    stoppedSkipFollowUp: string;
    stallStoppedNotice: string;
    /** The prompt the leader gets when the user continues a run the app closed on. */
    resumeAfterRestart: string;
    /** The button under the interrupted message of a team conversation. */
    resumeAfterRestartAction: string;
    fieldPlanApproval: string;
    fieldPlanApprovalHint: string;
    chatReceiptEmptyGoal: string;
    chatReceiptOtherTeam: string;
    fieldLeader: string;
    fieldLeaderHint: string;
    leaderPlaceholder: string;
    membersPlaceholder: string;
    pickerEmpty: string;
    suggestionTeamHint: string;
    deleteTeamAction: string;
    deleteTeamTitle: string;
    deleteTeamMessage: string;
    teamArchived: string;
    appScopeThis: string;
    appScopeAll: string;
  };

  /** Sidebar app switcher (product spec §5.1). */
  appSwitcher: {
    fileAccessFailed: string;
    empty: string;
    developmentDocs: string;
    general: string;
    generalDescription: string;
    recent: string;
    mine: string;
    discover: string;
    viewMore: string;
    create: string;
    enter: string;
    current: string;
    openLabel: string;
    remove: string;
    removeCreatedTitle: string;
    removeCreatedMessage: string;
    removeFailed: string;
    /** What the user can do after `removeFailed`. */
    removeFailedHint: string;
    createFailed: string;
    /** What the user can do after `createFailed`. */
    createFailedHint: string;
    createConversation: string;
    createPrompt: string;
  };
  /** The preview of an app made in 「创建应用」. */
  appDraft: {
    fixDraftHint: string;
    title: string;
    home: string;
    newExperts: string;
    newTeams: string;
    confirm: string;
    modify: string;
    adding: string;
    added: string;
    failed: string;
    /** What the user can do after `failed`. */
    failedHint: string;
    previewFailed: string;
    /** What the user can do after `previewFailed`. */
    previewFailedHint: string;
  };
  appMarket: {
    title: string;
    subtitle: string;
    searchPlaceholder: string;
    entryCount: string;
    emptyTitle: string;
    noMatches: string;
    emptyHint: string;
    use: string;
    enter: string;
    update: string;
    needsUpgrade: string;
    uses: string;
    addMarket: string;
    fromFolder: string;
    marketsTitle: string;
    removeMarket: string;
    removeMarketTitle: string;
    removeMarketMessage: string;
    confirmAddTitle: string;
    confirmUpdateTitle: string;
    previewTitle: string;
    needInstall: string;
    needUpdate: string;
    sitesTitle: string;
    scenesTitle: string;
    confirm: string;
    adding: string;
    addFailed: string;
    updateFailed: string;
    previewFailed: string;
    /** A scene's plugin could not be installed again. */
    repairFailed: string;
    /** What the user can do after a failed add, update or repair. */
    failedHint: string;
    /** What the user can do after `previewFailed`. */
    previewFailedHint: string;
    /** A market whose list of apps could not be read; `{name}` is the market. */
    marketUnreadable: string;
    remoteNeedsSha: string;
    nameMismatch: string;
    reservedMarketName: string;
    originConflict: string;
    entryMismatch: string;
    needsNewerAbu: string;
    pluginNotFound: string;
    pluginTooOld: string;
    pluginLacksReference: string;
    sceneDependencyMissing: string;
    invalidApp: string;
  };

  /** App home page (product spec §5.4) and app-bound conversations. */
  appHome: {
    modes: string;
    sceneRunTeam: string;
    sceneRunExpert: string;
    sceneRunSkill: string;
    sceneRunDefault: string;
    templates: string;
    connectorHintTitle: string;
    connectorHintBody: string;
    connectorHintConnect: string;
    connectorHintLater: string;
    sceneRunUnavailable: string;
    sceneOwnerUnavailable: string;
    sceneSkillUnavailable: string;
    sceneNeedsExtension: string;
    scenePreparing: string;
    scenePrepareFailed: string;
    /** An app's web page that did not load. */
    pageLoadFailed: string;
    removedNotice: string;
    removedCreatedNotice: string;
    removedAction: string;
    disabledNotice: string;
    offlineNotice: string;
    signedOutNotice: string;
  };

  toolbox: {
    agentNamePlaceholder: string;
    agentNameFormatHint: string;
    agentInstructionsLabel: string;
    agentAdvancedSection: string;
    agentSkillsPlaceholder: string;
    agentSkillsEmpty: string;
    title: string;
    skills: string;
    searchPlaceholder: string;
    footerDescription: string;
    // Extensions view tabs (插件 / 技能 / 连接器) — see ToolboxModal
    plugins: string;
    pluginsEmptyState: string;
    /** Third tab's label in the Extensions view — "连接器"/Connectors. */
    connectors: string;
    // Plugins tab (Task 10 UI) — installed list, marketplace browse, install disclosure
    pluginsMarketplaceTab: string;
    // Extensions 「市场 | 我的」 source sub-nav + the `···` menu on an installed item
    sourceMarket: string;
    sourceMine: string;
    /** "{name} 的操作" — accessible name of an installed item's `···` trigger. */
    itemMenuLabel: string;
    menuTrial: string;
    menuManage: string;
    menuUninstall: string;
    menuEdit: string;
    menuView: string;
    menuDelete: string;
    menuRemove: string;
    menuManagedByOrg: string;
    /** 「立即试用」prefilled prompt — `{name}` = item name, `{hint}` = its description. */
    trialPrompt: string;
    /** Hint used when an item has no description. */
    trialPromptFallback: string;
    pluginsAddMarketplace: string;
    pluginsAddMarketplaceTitle: string;
    pluginsManifestInvalidField: string;
    pluginsComponentMissing: string;
    pluginsComponentEmptySkills: string;
    pluginsBusy: string;
    pluginsChanging: string;
    pluginsCreate: string;
    pluginsDraft: string;
    pluginsAuthorConversation: string;
    pluginsAuthorPrompt: string;
    pluginsContinueEditing: string;
    pluginsUpdating: string;
    pluginsCheckChanges: string;
    pluginsPreviewUpdate: string;
    pluginsAuthorUpdateAvailable: string;
    pluginsAuthorUpdateHint: string;
    pluginsValidationPassed: string;
    pluginsUpdateDisclosureTitle: string;
    pluginsUpdateDisclosureSubtitle: string;
    pluginsReviewChanges: string;
    pluginsAuthoredSource: string;
    pluginsReadyToInstall: string;
    pluginsSourceFiles: string;
    pluginsUnchanged: string;
    pluginsDraftHint: string;
    pluginsConfiguration: string;
    pluginsConfigurationHint: string;
    pluginsMarketplaceNameConflict: string;
    pluginsMarketplaceIdentityChanged: string;
    pluginsMarketplaceAuthRequired: string;
    pluginsMarketplaceNotFound: string;
    pluginsRefreshMarketplace: string;
    pluginsCachedMarketplace: string;
    pluginsRecoveryNeeded: string;
    pluginsDeleteDraft: string;
    pluginsDeleteDraftWarning: string;
    pluginsJournalUnreadable: string;
    pluginsArchiveContinue: string;
    pluginsArchiveWarning: string;
    pluginsArchivedNotice: string;
    pluginsRetryRecovery: string;
    pluginsDisabledCapability: string;
    pluginsComponentInvalidJson: string;
    pluginsRequiresNewerAbu: string;
    pluginsComponentConflict: string;
    pluginsMarketplaceDirLabel: string;
    pluginsMarketplaceDirPlaceholder: string;
    pluginsMarketplaceDirHint: string;
    pluginsBrowseDir: string;
    pluginsMarketplaceReadFailed: string;
    /** What to check when an address could not be fetched for a reason the host did not classify. */
    pluginsMarketplaceAddressFailed: string;
    /** What to check when a folder could not be read as a market. */
    pluginsMarketplaceFolderFailed: string;
    pluginsBrowseFailed: string;
    pluginsNoMarketplaces: string;
    pluginsNoMarketplacesHint: string;
    pluginsRemoveMarketplace: string;
    pluginsRemoveMarketplaceTitle: string;
    pluginsRemoveMarketplaceMessage: string;
    /** A market whose fetched copy could not be deleted, so it is still listed; `{name}` is the market. */
    pluginsRemoveMarketplaceFailed: string;
    pluginsNoMatches: string;
    pluginsEntryCount: string;
    pluginsInstall: string;
    pluginsUpdate: string;
    pluginsUpdateSucceeded: string;
    pluginsUpdateReloadHint: string;
    /** Sidebar red-dot a11y label / Plugins-tab badge — "{count} updates available". */
    pluginsUpdatesAvailable: string;
    /** Singular form: English needs it, Chinese reuses the same wording. */
    pluginsUpdatesAvailableOne: string;
    pluginsUninstall: string;
    pluginsUninstallTitle: string;
    pluginsUninstallMessage: string;
    pluginsUninstallTeamsNote: string;
    usedByApps: string;
    pluginsUninstallFailed: string;
    pluginsSkillCount: string;
    pluginsServerCount: string;
    pluginsFromMarketplace: string;
    pluginsGoToMarketplace: string;
    /** 「我的」 empty state — the user has authored no plugins yet. */
    pluginsMineEmptyHint: string;
    pluginsDisclosureTeams: string;
    /** Heading of the group for installs whose marketplace is gone. */
    pluginsOrphanGroup: string;
    /** One line under it: they still work, and the detail dialog uninstalls. */
    pluginsOrphanHint: string;
    /** Title of the installed-plugin detail dialog opened from 「管理」. */
    pluginsManageTitle: string;
    /** Install disclosure — the screen that shows what executable code is coming in. */
    pluginsDisclosureTitle: string;
    pluginsDisclosureSubtitle: string;
    pluginsDisclosureSource: string;
    pluginsDisclosureSkills: string;
    pluginsDisclosureServers: string;
    pluginsDisclosureServersHint: string;
    /** Heading of the agents group — also reused by the manage dialog. */
    pluginsDisclosureAgents: string;
    /** Why one agent in the group will be skipped; one short tag per row. */
    pluginsDisclosureAgentExists: string;
    pluginsDisclosureAgentUnsafeName: string;
    pluginsDisclosureAgentEmptyPrompt: string;
    pluginsDisclosureCapabilities: string;
    pluginsDisclosureIgnoredTitle: string;
    pluginsDisclosureIgnoredHint: string;
    pluginsDisclosureSymlinkTitle: string;
    pluginsDisclosureSymlinkHint: string;
    /** List punctuation for the refused-link paths — `, ` reads wrong in zh. */
    pluginsDisclosureSymlinkSeparator: string;
    /** Shown when the artifact carried no verifiable signature. */
    pluginsDisclosureUnsigned: string;
    pluginsDisclosureNone: string;
    pluginsDisclosureLoading: string;
    pluginsInstalling: string;
    pluginsInstallFailed: string;
    pluginsInstallSucceeded: string;
    pluginsRemoteSourceBadge: string;
    pluginsUnsupportedTitle: string;
    pluginsUnsupportedRemote: string;
    pluginsPlanFailed: string;
    /** The package's own directory is a symlink, so nothing about it is trustworthy. */
    pluginsSymlinkRootRefused: string;
    pluginsPlanDenied: string;
    // Skills Section
    installedSkills: string;
    noInstalledSkills: string;
    skillMarketplace: string;
    createSkill: string;
    createWithAbu: string;
    createManually: string;
    nameFormatHint: string;
    agentNameTakenHint: string;
    skillNameTakenHint: string;
    /** The organization's policy blocks this skill name. */
    skillNamePolicyHint: string;
    itemSaveFailed: string;
    aiAssistedCreate: string;
    installFailed: string;
    // npm registry install
    installFromNpm: string;
    npmPackageName: string;
    npmPackagePlaceholder: string;
    npmRegistry: string;
    npmRegistryPlaceholder: string;
    npmRegistryHint: string;
    npmStepFetchingMetadata: string;
    npmStepDownloading: string;
    npmStepExtracting: string;
    npmStepInstalling: string;
    npmInstallSuccess: string;
    npmInstallFailed: string;
    npmNoSkillMd: string;
    npmPackageNotFound: string;
    npmAlreadyExists: string;
    npmOverwrite: string;
    npmFindAndInstall: string;
    // Agents Section
    installedAgents: string;
    noInstalledAgents: string;
    agentMarketplace: string;
    createAgent: string;
    mainAgent: string;
    defaultAgent: string;
    mainAgentDesc: string;
    // MCP Section
    mcpServers: string;
    configuredServers: string;
    addServer: string;
    addCustomServer: string;
    noServersConfigured: string;
    noServersConnected: string;
    myServers: string;
    exampleServers: string;
    serverName: string;
    serverNameRequired: string;
    serverNameExists: string;
    serverNameReserved: string;
    serverNameLockedHint: string;
    serverRenameFailed: string;
    serverCommand: string;
    serverArgs: string;
    transportType: string;
    transportStdio: string;
    transportHttp: string;
    serverUrl: string;
    serverUrlPlaceholder: string;
    serverHeaders: string;
    serverHeadersPlaceholder: string;
    serverTimeout: string;
    connected: string;
    connecting: string;
    reconnecting: string;
    disconnected: string;
    /** MCP server status after its connection failed. */
    connectionError: string;
    connect: string;
    disconnect: string;
    add: string;
    install: string;
    /** Danger action on items the user owns (their own experts / skills): they are deleted, not uninstalled. */
    deleteItem: string;
    installAndConnect: string;
    popularMCPServices: string;
    setupWithAbu: string;
    aiAssistedMCPSetup: string;
    // Source labels
    /** Source label for shipped (built-in) experts — shown as 「市场」 since v0.50: built-ins are the OSS market shelf. */
    sourceBuiltin: string;
    sourceProject: string;
    sourceUser: string;
    sourceFromPlugin: string;
    sourcePlugin: string;
    sourceEnterprise: string;
    sourceUnknown: string;
    // Generic "Description" label used in the agent/skill/MCP detail views
    detailDescription: string;
    noSkillsFound: string;
    noAgentsFound: string;
    systemSkills: string;
    customSkills: string;
    noCustomSkills: string;
    // Sub-tab labels
    tabSystem: string;
    tabCustom: string;
    tabConnected: string;
    tabConfigured: string;
    tabRecommended: string;
    createMCP: string;
    uploadFile: string;
    uploadSuccess: string;
    uploadSuccessDetail: string;
    uploadFailed: string;
    uploadFileCount: string;
    exportSkill: string;
    exportSuccess: string;
    exportFailed: string;
    // Import .askill (Task #25 part B)
    importSkill: string;             // menu label
    importSuccess: string;           // toast title
    importFailed: string;            // toast title
    importConflictTitle: string;     // confirm dialog
    importConflictMessage: string;   // "{name} 已存在，是否覆盖？"
    importConflictOverwrite: string; // "覆盖"
    // Merged upload entry — folder / .askill / .zip via click or drag-drop
    importEntry: string;             // menu label + modal title
    dropZoneHint: string;            // drag-drop zone hint
    pickFolder: string;              // "选择文件夹"
    pickFile: string;                // "选择文件 (.askill/.zip)"
    importSkippedFiles: string;      // "跳过 {n} 个隐藏文件：{names}"
    /** {n}, {names} — symlinks the copy refused, NOT hidden files. */
    importSkippedLinks: string;
    /** Joins the link paths in {@link importSkippedLinks}. */
    importSkippedLinksSeparator: string;
    /** {path} — the chosen folder is itself a symlink. */
    importSymlinkRootRefused: string;
    /** {name} — the .askill's frontmatter name is not one directory segment. */
    importUnsafeName: string;
    /** {name} — the organization's policy blocks the imported skill's name. */
    importPolicyDenied: string;
    /** The package has more than one SKILL.md at its root. */
    importAmbiguousManifest: string;
    /** {n}, {names} — entries packSkill will not put in an exported archive. */
    exportSymlinkRefused: string;
    manualAdd: string;
    // Skill detail & editor
    skillDetail: string;
    skillTrigger: string;
    skillTriggerPlaceholder: string;
    skillDoNotTrigger: string;
    skillDoNotTriggerPlaceholder: string;
    skillTags: string;
    skillAllowedTools: string;
    skillContext: string;
    skillContextInline: string;
    skillContextFork: string;
    skillMaxTurns: string;
    maxTurnsInheritGlobalHint: string;
    skillEnabled: string;
    skillDisabled: string;
    skillEdit: string;
    backToDetails: string;
    useNow: string;
    skillTryInChat: string;
    skillSave: string;
    skillSaveAndTest: string;
    skillEditorTitle: string;
    skillEditorName: string;
    skillEditorDescription: string;
    skillEditorDescriptionPlaceholder: string;
    skillEditorMetadata: string;
    skillEditorContent: string;
    skillEditorPreview: string;
    skillArgumentHint: string;
    skillUserInvocable: string;
    skillDisableAutoInvoke: string;
    skillLicense: string;
    skillAdvancedSettings: string;
    skillFiles: string;
    skillAddedBy: string;
    // Legacy category keys — retained for any straggler consumers, but
    // SkillsSection now drives its UX categorization through the
    // category* keys below (Task #25 taxonomy rework).
    mySkills: string;
    exampleSkills: string;
    globalSkills: string;
    projectSkills: string;
    // UX categories (Task #25 rework) — what users see in Toolbox.
    categoryMine: string;              // "我的"
    categoryAgentEvolved: string;      // "阿布沉淀"
    categoryAgentEvolvedBadge: string; // small badge e.g. "自进化"
    categoryAgentEvolvedEmpty: string; // placeholder when no drafts + no workspace-auto skills
    categoryBuiltin: string;           // "市场" (ships-with-Abu / catalog, vs "我的")
    skillSourceUser: string;
    skillSourcePlugin: string;
    skillPluginDisabled: string;
    skillSourceStandard: string;
    skillSourceProject: string;
    skillSourceWorkspaceAuto: string;
    skillShadowedBadge: string;
    skillShadowedHint: string;
    /** Skills 「市场」 hint card — outside skills arrive with plugins. */
    skillsMarketHintTitle: string;
    skillsMarketHintBody: string;
    skillsMarketGoPlugins: string;
    /** 市场 plugin row state — the plugin is installed; its switch is on 我的. */
    installedMark: string;
    /** Skills 「我的」 empty state — nothing the user wrote themselves yet. */
    skillsMineEmptyTitle: string;
    skillsMineEmptyHint: string;
    /** Connectors 「市场」 — the curated catalog plus the servers plugins brought in. */
    connectorsMarketTitle: string;
    connectorsFromPlugins: string;
    connectorsAdd: string;
    /** Accessible name of one catalog row's 添加 button — `{name}` is the connector. */
    connectorAddLabel: string;
    /** Connectors 「我的」 empty state — nothing the user configured by hand yet. */
    connectorsMineEmptyTitle: string;
    connectorsMineEmptyHint: string;
    /** Experts 「我的」 empty state — nothing the user created themselves yet. */
    agentsMineEmpty: string;
    agentsMineEmptyHint: string;
    installAgentSkills: string;
    installAgentSkillsPlaceholder: string;
    installAgentSkillsHint: string;
    installAgentSkillsButton: string;
    recommendedSkills: string;
    // Category filter
    categoryAll: string;
    categoryDocument: string;
    categoryDesign: string;
    categoryDevelopment: string;
    // Agent detail & editor
    agentDetail: string;
    agentModel: string;
    agentModelInherit: string;
    agentTools: string;
    agentDisallowedTools: string;
    agentToolPatternsHint: string;
    agentUnknownToolsWarning: string;
    agentAllTools: string;
    agentInvalidTools: string;
    agentSkills: string;
    agentMemory: string;
    agentMemorySession: string;
    agentMemoryProject: string;
    agentMemoryUser: string;
    agentMaxTurns: string;
    agentBackground: string;
    agentEdit: string;
    /** Provenance row on a plugin-contributed agent — it also says how to get rid of it; `{plugin}` is the plugin's display name. */
    agentFromPluginRemoveHint: string;
    itemFromPluginRemoveHint: string;
    /** Deleting an agent that one or more teams reference. */
    agentDeleteInTeamsTitle: string;
    agentDeleteInTeamsMessage: string;
    agentDeleteLeaderInTeamsMessage: string;
    agentDeleteAnyway: string;
    agentSave: string;
    agentSaveAndTest: string;
    /** Dialog titles — 新建专家 / 编辑专家, mirroring the team dialog. */
    agentEditorTitleNew: string;
    agentEditorTitleEdit: string;
    agentEditorName: string;
    agentEditorDescription: string;
    agentEditorMetadata: string;
    agentEditorContent: string;
    agentEditorPreview: string;
    myAgents: string;
    exampleAgents: string;
    // Agent detail panel display
    agentStartChat: string;
    agentIntro: string;
    agentExpertise: string;
    agentSamplePrompts: string;
    agentCategoryField: string;
    agentTagsField: string;
    // AgentEditor field placeholders
    agentIntroPlaceholder: string;
    agentExpertisePlaceholder: string;
    agentSamplePromptsPlaceholder: string;
    agentTagsPlaceholder: string;
    agentAutoDispatch: string;
    agentAutoDispatchHint: string;
    agentAutoDispatchOff: string;
    agentCategoryAll: string;
    agentCategoryResearch: string;
    agentCategoryDevelopment: string;
    agentCategoryWriting: string;
    noCustomAgents: string;
    // Connection test
    testConnection: string;
    testSuccess: string;
    mcpFromPlugin: string;
    testFailed: string;
    testing: string;
    // Tool count
    toolCount: string;
    toolCountWithApp: string;
    noTools: string;
    // Server logs
    viewLogs: string;
    noLogs: string;
    aiCreateAgentPrompt: string;
    aiCreateSkillPrompt: string;
    agentTestPrompt: string;
    // JSON config import
    formMode: string;
    jsonMode: string;
    jsonConfigLabel: string;
    jsonConfigPlaceholder: string;
    jsonConfigHint: string;
    jsonConfigInvalid: string;
    jsonConfigEmpty: string;
    // Skill drafts panel (Module G)
    draftsTitle: string;
    draftsCount: string;               // e.g. "{count} 个草稿"
    draftsAcceptAll: string;
    draftsRejectAll: string;
    draftsAccept: string;
    draftsReject: string;
    draftsConfirmAcceptAll: string;    // e.g. "确认采纳全部 {count} 个草稿？"
    draftsConfirmRejectAll: string;
    draftsAcceptError: string;
    /** {name} — the organization's policy blocks the draft's skill name. */
    draftsAcceptPolicyDenied: string;
    draftsRejectError: string;
    draftsTriggerReason: string;
    draftsCreatedAgo: string;          // "{when} 前"
    draftsExpiresIn: string;           // "{when} 后过期"
    draftsExpired: string;
    draftsEmpty: string;
    // Drafts onboarding (first draft ever)
    draftsOnboardTitle: string;
    draftsOnboardBody: string;
    draftsOnboardPickShy: string;
    draftsOnboardPickCompanion: string;
    draftsOnboardPickButler: string;
    draftsOnboardShyDesc: string;
    draftsOnboardCompanionDesc: string;
    draftsOnboardButlerDesc: string;
    draftsOnboardConfirm: string;
    // Interactive notice card · skill proposal (Module I)
    skillProposalCardTitle: string;
    skillProposalCardWhy: string;
    skillProposalCardExpand: string;
    skillProposalCardCollapse: string;
    skillProposalCardAccept: string;
    skillProposalCardReject: string;
    skillProposalCardRejectCategory: string;
    skillProposalCardAccepted: string;
    skillProposalCardRejected: string;
    skillProposalCardRejectedCategory: string;
    skillProposalCardDefer: string;      // "稍后处理" button (Task #43)
    skillProposalCardDeferred: string;   // settled-pill label for deferred state
    skillProposalCardMissing: string;   // draft file gone (accepted/expired elsewhere)
    skillProposalCardJump: string;      // "→ 打开技能面板" link label
    // First-use onboarding gate (Task #50)
    skillProposalCardOnboardGate: string;        // explanatory text
    skillProposalCardOnboardGateAction: string;  // button label
    // Interactive notice card · skill patched (Task #41)
    skillPatchedCardLabel: string;      // "Abu 修正了技能" / "Abu patched skill"
    // Grouped patch fold-row in MessageGroup
    skillPatchGroupLabel: string;       // "Abu 修改了技能" / "Abu modified skill"
    skillPatchGroupCount: string;       // "（{count} 处）" / "({count} locations)"
    // Interactive notice card · skill deleted (Task #17 v2)
    skillDeletedCardLabel: string;      // "Abu 删除了技能"
    skillDeletedCardRescuable: string;  // "可在 7 天内恢复"
    skillDeletedCardPermanent: string;  // "已永久删除"
    // Skill history modal (Task #24)
    historyMenuLabel: string;           // "查看历史" menu item
    historyModalTitle: string;          // "修改历史"
    historyEmpty: string;               // empty state explainer
    historyFileCount: string;           // "{count} 个文件"
    historyRevert: string;              // button label
    historyRevertSuccess: string;       // toast title
    historyRevertFailed: string;        // toast title (partial/full fail)
    historyRevertRestoredFiles: string; // "还原了 {count} 个文件"
    historyOpEdit: string;              // op badge
    historyOpPatch: string;
    historyOpWriteFile: string;
    historyOpRemoveFile: string;
    historyOpRevert: string;
    historyActionModified: string;      // file action badge
    historyActionCreated: string;
    historyActionRemoved: string;
    // Category blocks (Task #45 — reject-category undo)
    categoryBlocksTitle: string;        // "已屏蔽的同类提议"
    categoryBlocksCount: string;        // "{count} 条" interpolation
    categoryBlocksEmpty: string;        // (unused when hidden; kept for a11y)
    categoryBlocksUnblock: string;      // button label
    categoryBlocksUnblockError: string; // toast title on delete failure
    categoryBlocksHint: string;         // subtitle describing what these are
    // Enterprise capability source (a skill/plugin the organization pushed)
    enterpriseSkills: string;
    enterpriseMcp: string;
  };

  // Permission Dialog
  permission: {
    workspace: {
      title: string;
      description: string;
      capabilities: string[];
      warning: string;
    };
    shell: {
      title: string;
      description: string;
      capabilities: string[];
      warning: string;
    };
    fileWrite: {
      title: string;
      description: string;
      capabilities: string[];
      warning: string;
    };
    fileRead?: {
      title: string;
      description: string;
      capabilities: string[];
      warning: string;
    };
    folderSelect?: {
      title: string;
      description: string;
      selectButton: string;
      hint: string;
      authorizeTitle: string;
      authorizeDescription: string;
      authorizeButton: string;
      chooseDifferent: string;
      authorizeCapabilities: string[];
      authorizeWarning: string;
    };
    /** Toast: a folder was picked after the request it was picked for had ended. */
    folderRequestEnded: string;
    abuCanDo: string;
    allowAlways: string;
    deny: string;
    rememberChoice: string;
    rememberChoiceDescription: string;
    forgetAfterSession: string;
    // Duration options
    durationOnce: string;
    durationSession: string;
    duration24h: string;
    durationAlways: string;
    durationAlwaysConfirm: string;
    // Button labels per duration
    durationLabel: string;
    allowOnceButton: string;
    allowSessionButton: string;
    allow24hButton: string;
    allowAlwaysButton: string;
  };

  // Panels
  media: {
    compareOriginal: string;
    originalImage: string;
    newResult: string;
    previousImage: string;
    nextImage: string;
    allImages: string;
    collapseImages: string;
    editImage: string;
    editUnavailable: string;
    serviceUnavailable: string;
    instructionsUnsupported: string;
    otherAttachments: string;
    editing: string;
    editFailed: string;
    saveFailed: string;
    resultUnknown: string;
    stoppedWaiting: string;
    editInstructions: string;
    comments: string;
    comment: string;
    commentPlaceholder: string;
    markup: string;
    region: string;
    regionEdited: string;
    regionUnavailable: string;
    regionDraftUnavailable: string;
    pen: string;
    arrow: string;
    rectangle: string;
    text: string;
    color: string;
    eraser: string;
    brushSize: string;
    undo: string;
    redo: string;
    clear: string;
    ratio: string;
    ratioPrompt: string;
    videoUnavailable: string;
    videoReadFailed: string;
    videoDecodeFailed: string;
    videoFormatUnsupported: string;
    openInApp: string;
  };
  panel: {
    preview: string;
    /** Title of the tab that compares the one file a turn changed; `{name}` is the file name. */
    changesTabSingle: string;
    /** Title of that tab for several files; `{name}` is the first file name, `{count}` the number of files. */
    changesTabMany: string;
    /** The two layouts of a comparison in the changes tab: before above after, and before beside after. */
    diffUnified: string;
    diffSplit: string;
    /** Button of the changes tab that opens the file in view in the side preview. */
    openFile: string;
    /** Shown in the changes tab for a file that has no line comparison. */
    noDiffToShow: string;
    /** Shown in the changes tab when the saved changes of the turn cannot be read. */
    changesUnreadable: string;
    /** First line of the changes tab of a turn that is undone. */
    changesUndone: string;
    selectWorkspace: string;
    noFilesModified: string;
    recentlyUsed: string;
    selectOtherFolder: string;
    instructionsTitle: string;
    instructionsDesc: string;
    instructionsPlaceholder: string;
    instructionsSaving: string;
    instructionsSaveFailed: string;
    memoryEmpty: string;
    memoryTitle: string;
    memoryDesc: string;
    memoryPlaceholder: string;
    memoryClear: string;
    memoryClearTitle: string;
    memoryClearMessage: string;
    memoryClearConfirm: string;
    openInFinder: string;
    closePreview: string;
    fullscreen: string;
    exitFullscreen: string;
    openInApp: string;
    openInAppFailed: string;
    moreActions: string;
    copyPath: string;
    copyPathDone: string;
    copyPathFailed: string;
    saveAs: string;
    saveAsDone: string;
    saveAsFailed: string;
    saved: string;
    saving: string;
    saveError: string;
    previewMode: string;
    reloadPreview: string;
    selectElement: string;
    sourceMode: string;
    unsupportedFileType: string;
    showInFinder: string;
    failedToReadFile: string;
    passwordProtectedFile: string;
    fileNotFound: string;
    keptCopyNotice: string;
    cloudFileNotice: string;
    // Editable preview (P2): autosave + external-change conflict notices
    saveFailedTitle: string;
    externalChangeTitle: string;
    externalChangeMessage: string;
    // Version history (P4): per-file snapshot list + revert
    versionHistory: string;
    versionHistoryEmpty: string;
    versionHistoryRevert: string;
    versionHistoryReverted: string;
    versionHistoryRevertFailedTitle: string;
    versionHistoryLoadFailed: string;
    versionSourceAi: string;
    versionRevertPoint: string;
    /** {name}, {time} */
    versionRestoreTitle: string;
    versionRestoreMessage: string;
    versionRestoreConfirm: string;
    // ChangedFilesSection
    changedFiles: string;
    changedFilesEmpty: string;
    /** {count} */
    changedFilesMore: string;
    operationDelete: string;
    viewChanges: string;
    operationModify: string;
    operationCreate: string;
    showInFinderButton: string;
    noReferencedFiles: string;
    filesCount: string;
    addFile: string;
    // RightPanel
    details: string;
    hidePanel: string;
    showPanel: string;
    taskSummary: string;
    // TaskProgressPanel
    progress: string;
    progressEmptyHint: string;
    collapse: string;
    // Preview: PDF
    pdfPage: string;
    pdfZoomIn: string;
    pdfZoomOut: string;
    pdfPrevPage: string;
    pdfNextPage: string;
    pdfFitWidth: string;
    pdfFit: string;
    previewFitWindow: string;
    previewActualSize: string;
    pdfRotate: string;
    // Preview: XLSX
    xlsxSheetLabel: string;
    xlsxRowsShowing: string;
    // Preview: CSV
    csvNoData: string;
    // Preview: common
    loadingDocument: string;
    // Preview: PPTX fallback (lib renderer fails on some python-pptx output)
    pptxPreviewUnavailable: string;
    openWithPowerPoint: string;
    // Preview: data-URL image (no file path)
    imagePreview: string;
    imageType: string;
    imageZoomIn: string;
    imageZoomOut: string;
    imageRotateLeft: string;
    imageRotateRight: string;
    imageResetView: string;
    imageDoubleClickReset: string;
    imageCopy: string;
    imageCopied: string;
    imageCopyFailed: string;
    // WorkspaceFileTree (the lazily loaded file tree of the task summary)
    fileTree: {
      /** Nested list of the workspace folder's menu: the recent folders and the system folder picker. */
      changeFolder: string;
      title: string;
      empty: string;
      loadError: string;
      folderDeleted: string;
      loading: string;
      moreActions: string;
      newFolder: string;
      addFile: string;
      refresh: string;
      newFolderPlaceholder: string;
      newFolderFailed: string;
      addFileFailed: string;
      // Per-node context menu (code-canvas P1)
      revealInFinder: string;
      addToChat: string;
      addedToChat: string;
      copyPath: string;
      copyPathDone: string;
      rename: string;
      renameFailed: string;
      newFile: string;
      newFilePlaceholder: string;
      newFileFailed: string;
      delete: string;
      confirmDelete: string;
      moveToTrash: string;
      deleteFailed: string;
      invalidName: string;
      alreadyExists: string;
    };
  };

  // Workspace tabs (preview / browser / terminal tab strip)
  workspace: {
    newTab: string;
    newBrowserTab: string;
    newTerminalTab: string;
    closeTab: string;
    closeTabLabel: string;
    closeOtherTabs: string;
    closeAllTabs: string;
    tabListLabel: string;
    newTabPage: string;
    terminalTitle: string;
    browserTitle: string;
    agentTitle: string;
    summaryTitle: string;
    summaryDesc: string;
    browserDesc: string;
    terminalDesc: string;
    agentStatusQueued: string;
    agentStatusRunning: string;
    agentStatusSucceeded: string;
    agentStatusFailed: string;
    agentStatusStopped: string;
    agentStatusIncomplete: string;
    agentStatusDone: string;
    agentStatusError: string;
    agentTools: string;
    agentTokens: string;
    agentNoSteps: string;
    agentFullProcessUnavailable: string;
    /** Member tab header note when the process is replayed from the message snapshot. */
    agentPersistedProcess: string;
    /** Member tab header note while the dispatch is still running (live execution source). */
    teamLiveProcess: string;
    /** Team overview tab (in-conversation team). */
    teamTitle: string;
    teamNotPinned: string;
    teamLeaderBadge: string;
    teamLeaderIdle: string;
    teamMembersHeader: string;
    teamNoMembers: string;
    teamMemberIdle: string;
    teamDispatchCount: string;
    teamNoDispatchYet: string;
    teamDispatchOrdinal: string;
    teamOpenDispatch: string;
    teamOpenOverview: string;
    teamStopDispatch: string;
    teamStopDispatchShort: string;
    teamStopDispatchShortNamed: string;
    teamAppendInstruction: string;
    teamStalledFor: string;
    teamDispatchInterrupted: string;
    teamMemberBarCollapse: string;
    teamMemberBarExpand: string;
    teamMemberBarCollapsed: string;
    /** Singular form of teamMemberBarCollapsed, used when the count is exactly 1. */
    teamMemberBarCollapsedOne: string;
    /** Member strip pill: N stored members no live agent answers to. */
    teamMemberBarUnresolved: string;
    /** Singular form of teamMemberBarUnresolved, used when the count is exactly 1. */
    teamMemberBarUnresolvedOne: string;
    teamMemberBarUnresolvedHint: string;
    agentRichContentReleased: string;
    agentRichContentPartiallyRetained: string;
    startHere: string;
    terminalProcessExited: string;
    terminalStartFailed: string;
    terminalCopy: string;
    terminalPaste: string;
    terminalSelectAll: string;
    browser: {
      back: string;
      forward: string;
      reload: string;
      openExternal: string;
      addressPlaceholder: string;
      takeControl: string;
      handBack: string;
      yielding: string;
      humanControl: string;
      controlFailed: string;
      popupBlocked: string;
      startPrompt: string;
      framingHint: string;
      dismissHint: string;
      selectElement: string;
    };
  };

  // Folder Selector
  folder: {
    selectFolder: string;
    selectWorkspaceFolder: string;
    recentFolders: string;
    browse: string;
    clearWorkspace: string;
    loadFolder: string;
    selectOtherFolder: string;
  };

  // Scheduled Tasks
  schedule: {
    teamExecutor: string;
    teamExecutorNone: string;
    teamExecutorSearch: string;
    teamExecutorEmpty: string;
    teamExecutorHint: string;
    teamAutoPaused: string;
    teamPlanUnconfirmed: string;
    title: string;
    newTask: string;
    editTask: string;
    taskName: string;
    taskNamePlaceholder: string;
    taskPrompt: string;
    taskPromptPlaceholder: string;
    frequency: string;
    frequencyHourly: string;
    frequencyDaily: string;
    frequencyWeekly: string;
    frequencyWeekdays: string;
    frequencyManual: string;
    executionTime: string;
    minuteOfHour: string;
    dayOfWeek: string;
    sunday: string;
    monday: string;
    tuesday: string;
    wednesday: string;
    thursday: string;
    friday: string;
    saturday: string;
    bindSkill: string;
    bindSkillNone: string;
    workspacePath: string;
    workspacePathPlaceholder: string;
    statusActive: string;
    statusPaused: string;
    runNow: string;
    pause: string;
    resume: string;
    edit: string;
    delete: string;
    deleteConfirm: string;
    lastRun: string;
    nextRun: string;
    never: string;
    noTasks: string;
    noTasksHint: string;
    noTasksCTA: string;
    runHistory: string;
    noRuns: string;
    runStatusRunning: string;
    runStatusCompleted: string;
    runStatusError: string;
    viewConversation: string;
    ago: string;
    startedAtLabel: string;
    completedAtLabel: string;
    running: string;
    activeCount: string;
    skippedDangerousOp: string;
    // v2 additions
    description: string;
    descriptionPlaceholder: string;
    backToList: string;
    taskDetail: string;
    prompt: string;
    schedule: string;
    status: string;
    totalRuns: string;
    taskCompleted: string;
    catchupTaskName: string;
    taskError: string;
    onlyRunWhileAwake: string;
    askAbuToCreate: string;
    askAbuCreatePrompt: string;
    // Output
    outputChannel: string;
    outputChannelNone: string;
    /**
     * F2 (2026-09-04) — answers the question this field always invited and
     * never answered: "does the run ask ME here?" It does now. The scheduler
     * builds its approval target from these same fields
     * (`core/im/approvalTarget.ts`), so a prompt lands exactly where the
     * results land, and 「不推送」 means an ask has nowhere to go and is
     * refused. The label says 结果与审批 for the same reason.
     */
    outputChannelHint: string;
    outputToGroup: string;
    outputToDM: string;
    outputChatIdPlaceholder: string;
    outputUserIdPlaceholder: string;
    outputPushFailed: string;
    /** Field label + hint for the unattended autonomy tier */
    permissionMode: string;
    permissionModeHint: string;
    /** Option label: the task follows the global settings permission mode (the default). */
    permissionModeFollowSettings: string;
    /** {origin} — a per-site browser refusal during an unattended run */
    denialBrowserSite: string;
    /** {command} */
    denialCommand: string;
    /** {path} */
    denialFile: string;
    /** {count} — trailer when more denials happened than are listed */
    denialMore: string;
    /** {mode} {list} — appended to a failed run's result text */
    denialSummary: string;
    /** The run stopped itself after consecutive browser-authorization refusals. */
    abortedBrowserDenials: string;
    /** U5 authorization visibility on the task detail page. */
    browserAuthTitle: string;
    browserAuthDesc: string;
    browserAuthOff: string;
    browserAuthNone: string;
    browserAuthMore: string;
    browserAuthManage: string;
  };

  // Triggers
  trigger: {
    title: string;
    newTrigger: string;
    editTrigger: string;
    infoBanner: string;
    triggerName: string;
    triggerNamePlaceholder: string;
    description: string;
    descriptionPlaceholder: string;
    triggerPrompt: string;
    triggerPromptPlaceholder: string;
    promptHint: string;
    filterType: string;
    filterAlways: string;
    filterKeyword: string;
    filterRegex: string;
    keywords: string;
    keywordsPlaceholder: string;
    regexPattern: string;
    regexPlaceholder: string;
    filterField: string;
    filterFieldPlaceholder: string;
    filter: string;
    capability: string;
    capabilityReadTools: string;
    capabilityReadToolsDescription: string;
    capabilitySafeTools: string;
    capabilitySafeToolsDescription: string;
    capabilityFull: string;
    capabilityFullDescription: string;
    capabilityCustomLegacy: string;
    capabilityCustomLegacyDescription: string;
    capabilityHint: string;
    capabilityFullWarning: string;
    debounceEnabled: string;
    debounce: string;
    seconds: string;
    bindSkill: string;
    bindSkillNone: string;
    workspacePath: string;
    workspacePathPlaceholder: string;
    status: string;
    statusActive: string;
    statusPaused: string;
    pause: string;
    resume: string;
    edit: string;
    delete: string;
    deleteConfirm: string;
    totalRuns: string;
    httpEndpoint: string;
    copyEndpoint: string;
    curlExample: string;
    prompt: string;
    runHistory: string;
    noRuns: string;
    runStatusRunning: string;
    runStatusCompleted: string;
    runStatusError: string;
    runStatusFiltered: string;
    runStatusDebounced: string;
    viewConversation: string;
    lastTriggered: string;
    noTriggers: string;
    noTriggersHint: string;
    noTriggersCTA: string;
    askAbuToCreate: string;
    askAbuCreatePrompt: string;
    // Statistics
    statsSuccessRate: string;
    statsAvgNotAvailable: string;
    statsCompleted: string;
    statsErrors: string;
    statsFiltered: string;
    // Templates
    useTemplate: string;
    templateAlertSOP: string;
    templateAlertSOPDesc: string;
    templateAlertSOPPrompt: string;
    templateAlertSOPKeywords: string;
    templateLogWatch: string;
    templateLogWatchDesc: string;
    templateLogWatchPrompt: string;
    templatePeriodicCheck: string;
    templatePeriodicCheckDesc: string;
    templatePeriodicCheckPrompt: string;
    // Toast messages
    triggerCompleted: string;
    triggerError: string;
    outputPushSent: string;
    outputPushFailed: string;
    outputEnabled: string;
    // Source types
    sourceType: string;
    sourceHttp: string;
    sourceFile: string;
    sourceCron: string;
    // File source
    filePath: string;
    filePathPlaceholder: string;
    fileEvents: string;
    fileEventCreate: string;
    fileEventModify: string;
    fileEventDelete: string;
    filePattern: string;
    filePatternPlaceholder: string;
    // Cron source
    cronInterval: string;
    cronIntervalPlaceholder: string;
    // Quiet hours
    quietHours: string;
    quietHoursEnabled: string;
    quietHoursStart: string;
    quietHoursEnd: string;
    quietHoursHint: string;
    // Time formatting
    timeJustNow: string;
    timeMinutes: string;
    timeHours: string;
    timeDays: string;
    // Detail page units
    debounceSeconds: string;
    debounceOff: string;
    totalRunsCount: string;
    cronIntervalSeconds: string;
    duplicateName: string;
    testTrigger: string;
    testTriggerSent: string;
    conversationDeleted: string;
    // Output config
    outputConfig: string;
    enableOutput: string;
    outputPlatform: string;
    webhookUrl: string;
    webhookUrlPlaceholder: string;
    customHeaders: string;
    customHeadersPlaceholder: string;
    testPush: string;
    testPushSuccess: string;
    testPushFailed: string;
    extractMode: string;
    extractLastMessage: string;
    extractFull: string;
    extractTemplate: string;
    templatePlaceholder: string;
    templateVariables: string;
    outputSent: string;
    outputFailed: string;
    outputRetry: string;
    // IM source
    imSource: string;
    imSelectChannel: string;
    imNoChannels: string;
    imListenScope: string;
    imScopeAll: string;
    imScopeMentionOnly: string;
    imScopeDirectOnly: string;
    imChatId: string;
    imChatIdPlaceholder: string;
    senderMatch: string;
    senderMatchPlaceholder: string;
    imWebhookUrl: string;
    imWebhookUrlHint: string;
    outputTargetWebhook: string;
    outputTargetIMChannel: string;
    outputSelectChannel: string;
    /** F2 — the trigger editor's output channel is the trigger's approval
     *  channel too (`triggerEngine.ts` builds the target from it), and says
     *  so here for the same reason the scheduler's hint does. */
    outputChannelApprovalHint: string;
    outputToGroup: string;
    outputToDM: string;
    outputChatIdPlaceholder: string;
    outputUserIdPlaceholder: string;
  };

  // IM Channel Settings
  imChannel: {
    title: string;
    description: string;
    addChannel: string;
    editChannel: string;
    channelName: string;
    channelNamePlaceholder: string;
    platform: string;
    appId: string;
    appIdPlaceholder: string;
    appSecret: string;
    appSecretPlaceholder: string;
    capability: string;
    capabilityChatOnly: string;
    capabilityReadTools: string;
    capabilitySafeTools: string;
    capabilityFull: string;
    responseMode: string;
    responseMentionOnly: string;
    responseMentionOnlyHint: string;
    responseAllMessages: string;
    responseAllMessagesHint: string;
    allowedUsers: string;
    allowedUsersPlaceholder: string;
    allowedUsersHint: string;
    workspacePaths: string;
    workspacePathsPlaceholder: string;
    sessionTimeout: string;
    sessionTimeoutMinutes: string;
    maxRounds: string;
    webhookUrl: string;
    webhookUrlHint: string;
    /** LAN callback opt-in (default off) — see settingsStore imChannel. */
    allowLanWebhook: string;
    allowLanWebhookHint: string;
    allowLanWebhookRestart: string;
    heartbeatRequiresLanWebhook: string;
    statusConnected: string;
    statusDisconnected: string;
    statusError: string;
    enable: string;
    disable: string;
    deleteConfirm: string;
    noChannels: string;
    noChannelsHint: string;
    activeSessions: string;
    // IM conversation info bar (Phase 3C)
    infoBarCapability: string;
    infoBarStarted: string;
    infoBarRounds: string;
    infoBarGroup: string;
    infoBarEndSession: string;
    infoBarEndConfirm: string;
    sessionResetConfirm: string;
    sessionRecovered: string;
    sessionExpiredHint: string;
    /** Session rolled over after hitting the per-session round cap. {rounds} */
    sessionRolledOver: string;
    sessionQueueFull: string;
    /**
     * What the sender is told when a run ended before the sidecar accepted it
     * and there is no assistant reply to forward (#549). The oversize one
     * names the reset keyword sessionMapper already listens for, because a
     * new session is the only way that conversation continues.
     */
    runPayloadTooLarge: string;
    runServiceUnavailable: string;
    /** Any other run that ended in error without an answer. {error} */
    errorReply: string;
    timeoutHint: string;
    groupConnection: string;
    groupBehavior: string;
    groupAccess: string;
    wechatBind: string;
    wechatBindHint: string;
    wechatScanQR: string;
    wechatWaiting: string;
    wechatExpireIn: string;
    wechatScanned: string;
    wechatSuccess: string;
    wechatExpired: string;
    wechatRetry: string;
    wechatRebind: string;
    wechatAccount: string;
    wechatSessionExpired: string;
    /** Unattended approval request pushed into the IM chat. The user answers
     *  by replying with a bare 同意 / 拒绝. {action} {reason} {minutes}
     *  🔴 {action} and {reason} are MODEL-AUTHORED and sanitized+fenced by
     *  `sanitizeUntrustedPromptField`; the reply instruction and the deadline
     *  MUST stay AFTER the fenced region in every translation, or a crafted
     *  action string can forge them.
     *  {context} is the pre-composed, already-sanitized task/origin block (or
     *  empty). It must stay INSIDE the fenced region, before {action}. */
    approvalPrompt: string;
    /** One line of {@link approvalPrompt}'s {context}: which automation is
     *  asking. Without it a user with several scheduled tasks cannot tell what
     *  they are approving, and the only safe answer is always 拒绝. {task} */
    approvalPromptTask: string;
    /** One line of {@link approvalPrompt}'s {context}: the site the action
     *  targets. {origin} */
    approvalPromptOrigin: string;
    /** One line of {@link approvalPrompt}'s {context}: the page the action is
     *  happening ON, when the target is an embedded region inside it. The
     *  remote approver is the reader with no browser in front of them, so a
     *  bare third-party origin is a site they never visited. {origin} */
    approvalPromptPageOrigin: string;
    /** Receipt after the user replied 拒绝. */
    approvalReceiptDenied: string;
    /** Receipt after nobody answered in time. {minutes} */
    approvalReceiptTimeout: string;
    /** Receipt after a request was refused for exceeding the outstanding
     *  approval cap. {max} */
    approvalReceiptTooMany: string;
  };

  // Window Close Dialog
  windowClose: {
    title: string;
    message: string;
    agentRunningWarning: string;
    /** The question asked when the application is quit while a conversation is running. */
    quitWhileRunning: string;
    /** Background commands that quitting stops ({count}). */
    backgroundCommandsRunning: string;
    /** Singular of `backgroundCommandsRunning`, for exactly one command. */
    backgroundCommandsRunningOne: string;
    quit: string;
    minimize: string;
    rememberChoice: string;
  };

  // Desktop pet window (standalone Tauri window)
  pet: {
    openMain: string;
    closePet: string;
    closeMenu: string;
    reply: string;
    replyPlaceholder: string;
    needAuth: string;
    expand: string;
    collapse: string;
    status: {
      idle: string;
      running: string;
      waiting: string;
      error: string;
      done: string;
    };
  };

  // Updates
  updates: {
    newVersionAvailable: string;
    currentVersion: string;
    latestVersion: string;
    checkForUpdates: string;
    update: string;
    checking: string;
    upToDate: string;
    downloadUpdate: string;
    releaseNotes: string;
    checkFailed: string;
    justChecked: string;
    unsupportedBuild: string;
    unsupportedBuildShort: string;
    getFromWebsite: string;
    preparingDownload: string;
    downloading: string;
    verifying: string;
    installing: string;
    restartToInstall: string;
    preparingRestart: string;
    restartFailed: string;
    restartCancelled: string;
    restartTimeout: string;
    exitTimeout: string;
    preparationTimeout: string;
    downloadFailed: string;
    retry: string;
    viewOnGitHub: string;
  };

  // About
  about: {
    feedback: string;
    /** 版本 page header description. */
    versionDescription: string;
    deviceId: string;
    deviceIdHint: string;
    copied: string;
    disclaimerLink: string;
    /** Suffix appended after the disclaimer link label, e.g. " (Full)". */
    disclaimerFullSuffix: string;
    licenseLinkLabel: string;
    disclaimerTitle: string;
    disclaimerClose: string;
  };

  // 「关于作者」 page
  author: {
    title: string;
    name: string;
    tagline: string;
    role: string;
    vibe: string;
    build: string;
    contactTitle: string;
    wechatLabel: string;
    /** One line under the tile. */
    wechatCaption: string;
    /** Fuller sentence shown in the zoomed view. */
    wechatCaptionFull: string;
    sponsorLabel: string;
    sponsorCaption: string;
    sponsorCaptionFull: string;
    xiaohongshu: string;
    x: string;
    github: string;
    website: string;
    zoomHint: string;
    /** Feedback page footer: the question … */
    feedbackLink: string;
    /** … and the link that answers it. */
    feedbackLinkAction: string;
  };

  // First-launch disclaimer banner
  disclaimerBanner: {
    line1: string;
    line2: string;
    line3: string;
    viewFull: string;
    dismiss: string;
  };

  // Quick Start Guide
  guide: {
    title: string;
    step1Title: string;
    step1Desc: string;
    step1Link: string;
    step2Title: string;
    step2Desc: string;
    step3Title: string;
    step3Desc: string;
    step4Title: string;
    step4Desc: string;
    dismiss: string;
  };

  // Command Confirmation Dialog
  commandConfirm: {
    /** A command's purpose in the model's own words, as a marked line above the command at every
     *  level; {purpose} */
    purposeLine: string;
    title: string;
    titleDanger: string;
    titleBlock: string;
    description: string;
    descriptionDanger: string;
    descriptionBlock: string;
    cancel: string;
    confirm: string;
    blocked: string;
    userCancelled: string;
    /** Team run: action refused pending the user's confirmation (never blocks). */
    teamPendingConfirmation: string;
    aiDenied: string;
    browserAction: string;
    browserReason: string;
    browserDenied: string;
    selfExtensionReason: string;
    selfExtensionDenied: string;
    /** save_agent approval summary mode: no AGENT.md on disk under that name — a new expert. */
    selfExtensionSaveAgentNew: string;
    /** save_agent approval summary mode: an AGENT.md is already on disk under that name — it will be replaced. */
    selfExtensionSaveAgentReplace: string;
    /** save_team summary label: this call creates a team that does not exist yet. */
    selfExtensionSaveTeamNew: string;
    /** save_team summary label: this call overwrites a team of the same name. */
    selfExtensionSaveTeamReplace: string;
    browserTitle: string;
    browserDescription: string;
    browserSiteDenied: string;
    browserScriptReason: string;
    /** Answering a dialog the PAGE put up (`handle_dialog`) — a different
     *  consent from clicking a button the user named, so it is asked for
     *  separately and never rides the conversation grant.
     *
     *  Must NOT send the user to look at the page: on this channel the
     *  built-in browser has already intercepted the dialog over CDP, so the
     *  native box is not on screen (R2-2, 2026-09-06 review). The honest
     *  fallback is what Abu itself reported — `get_dialog` is free and
     *  read-only, so the text is normally in the message right above the
     *  approval box. */
    browserDialogAnswerReason: string;
    /** Chrome-extension channel only: that channel cannot see a native dialog,
     *  so `handle_dialog` PRE-ARMS the answer to the next one — a blind
     *  signature, and a different thing to consent to. */
    browserDialogArmReason: string;
    /** A `batch` carrying a page-script step — refused whole, never partly run. */
    browserBatchScriptStep: string;
    browserBatchTooManySteps: string;
    browserBatchMalformed: string;
    /** Unattended run, master switch off — the whole browser surface is
     *  unavailable regardless of the per-class policy. */
    browserUnattendedDisabled: string;
    /** Unattended or attended run whose operation-class policy is set to
     *  'deny' for this kind of browser action. */
    browserPolicyDenied: string;
    /** Why an upload is being asked about — the sentence every ask channel
     *  (desktop dialog and IM) shows above the file list and the target
     *  site. */
    browserUploadReason: string;
    /**
     * The upload confirmation's own wording (acceptance F5).
     *
     * An upload had been asked about with the generic browser-action box, so
     * the question read 「浏览器操作: abu-browser__upload_file (origin)」 over a
     * button that said 「确认执行」 — an internal tool name and a verb that
     * does not say a file is leaving the machine. These say the decision
     * instead: how many files, to which site, confirmed with 「确认上传」.
     * `{host}` is a hostname, never a full path.
     */
    browserUploadTitle: string;
    /** Singular of `browserUploadTitle`; both locales read badly with "1 files". */
    browserUploadTitleOne: string;
    /** Stands in for `{host}` when the target origin could not be resolved. */
    browserUploadHostThisSite: string;
    /** Wraps `{host}` when the upload targets a region embedded in the page. */
    browserUploadHostEmbedded: string;
    /** The line under the upload title. */
    browserUploadDescription: string;
    /** Primary button of the upload confirmation. */
    browserUploadConfirm: string;
    /** Primary button when 「以后都允许该网站」 is offered beside it. */
    browserUploadConfirmOnce: string;
    /** `files` could not be read as a list of paths. */
    browserUploadMalformed: string;
    /** More files than one submission may carry. `{max}` */
    browserUploadTooManyFiles: string;
    /** Outside every workspace the user authorized. `{name}` */
    browserUploadNotAuthorized: string;
    /** Missing, or not a regular file. `{name}` */
    browserUploadNotAFile: string;
    /** A symbolic link — refused rather than followed. `{name}` */
    browserUploadSymlink: string;
    /** Over the per-file or per-call size ceiling. `{name}` `{max}` */
    browserUploadTooLarge: string;
    /** The filesystem reported neither an mtime nor an inode for the file, so
     *  nothing could be frozen that identifies it later (review F1). */
    browserUploadUnidentifiable: string;
    browserServerDisabled: string;
    browserEnterprisePolicyDenied: string;
    /** Unattended run on a site that carries no standing "allowed" verdict —
     *  the cross-origin fail-closed baseline. */
    browserUnattendedSiteNotAllowed: string;
    /** Unattended run whose policy says "ask", with no approval channel able
     *  to answer. */
    browserUnattendedConfirmUnavailable: string;
    /** Unattended run whose capability tier carries no browser access at all —
     *  a tier decision, not an operation-policy one. */
    browserUnattendedCapabilityDenied: string;
    /** Unattended run whose target site could not be determined (the browser
     *  host did not answer, or the action names no resolvable page). */
    browserUnattendedOriginUnverified: string;
    /** Unattended run on a URL `highRiskSites.ts` classified as money
     *  movement / government. Denied outright — nobody can answer for a wire
     *  transfer. */
    browserUnattendedHighRiskSite: string;
    /** Strengthened confirmation copy shown when an ATTENDED run wants to act
     *  on a high-risk URL. Replaces `browserReason`, and the dialog offers no
     *  "always allow this site". */
    browserHighRiskReason: string;
    /** U6 / F2.4 — unattended run whose target site is asking for a login. The
     *  run cannot sign in, and retrying would just keep hitting the wall. */
    browserUnattendedLoginRequired: string;
    /** U6 / F2.4 — appended to an ATTENDED browser tool result when the target
     *  site is asking for a login. Not a refusal: the action still ran, and
     *  this tells the model (and the user reading the tool panel) what has to
     *  happen before the next step can work. */
    browserLoginRequiredHint: string;
    /** The user answered the IM approval prompt with "拒绝". */
    browserUnattendedImDenied: string;
    /** Nobody answered the IM approval prompt before it expired. {minutes} */
    browserUnattendedImTimeout: string;
    /** The run needed approval, but its conversation is bound to no IM chat —
     *  a system notification was raised instead. */
    browserUnattendedImNoBinding: string;
    /** Too many approval prompts are already outstanding for this
     *  conversation. {max} */
    browserUnattendedImTooMany: string;
    /** The approval prompt could not be delivered to the IM chat. */
    browserUnattendedImUndeliverable: string;
    /** The run was stopped while its approval prompt was still outstanding. */
    browserUnattendedImAborted: string;
    /** Conversation-scoped approval button (30-minute TTL, this conversation
     *  only) — shown when a persistent site grant is also offered. Named for
     *  what it actually grants: "this conversation", not "once". */
    browserAllowOnce: string;
    /** "Always allow this site" button — fixed text; the origin itself is
     *  shown in the dialog's command display, keeping the button short no
     *  matter how long the URL is. */
    browserAlwaysAllowSite: string;
    /** Appended to whichever "always allow" label is showing while the
     *  scripting row is set to 'allow'. The verdict this click writes is the
     *  same one either way; what changes is what it unlocks — with that row on
     *  'allow', a standing 'allowed' site is the whole remaining precondition
     *  for running scripts on it without a dialog (and for an automatic run to
     *  script there at all), so the label has to name that second door.
     *
     *  A SUFFIX rather than a second full label on purpose: as soon as the
     *  embedded-regions label existed, a label-per-combination turned into a
     *  nested ternary where the regions branch short-circuited this one and
     *  the scripting warning silently vanished (round-2 F2). Composed, the two
     *  facts cannot hide each other. */
    browserAlwaysAllowSiteScriptsSuffix: string;
    /** Named above the buttons when the page embeds regions (iframes) from
     *  other sites the automation can address. Those are authorized on their
     *  own account, so the user has to see them before approving — and
     *  "always allow" then writes a grant for each one separately, never a
     *  wildcard. `{origins}` is the comma-separated list. */
    browserEmbeddedOrigins: string;
    /** Said after the list when the page embeds more regions than one dialog
     *  should ask about at once. Those are NOT granted by this click — the
     *  grant covers exactly the origins printed above it. `{count}` is how
     *  many were left out. */
    browserEmbeddedOriginsMore: string;
    /** The page the action is happening ON, shown whenever it is not the same
     *  site as the action's own target — a click inside a third-party region
     *  otherwise names only that region, leaving the user to approve something
     *  for a page the dialog never mentions. `{origin}` is the page's. */
    browserPageOrigin: string;
    /** The "always allow" button while embedded regions are listed: the click
     *  grants the page AND those regions, and the label has to say so rather
     *  than let the user discover it afterwards. `{count}` is how many
     *  regions — the ones actually listed, which are the ones granted. */
    browserAlwaysAllowSiteWithEmbedded: string;
    /** "Block this site" button — writes a persistent 'denied' verdict and
     *  refuses the pending action. Offered whenever the origin is known,
     *  including for requests that may not be granted permanently. */
    browserBlockSite: string;
    pluginToolAction: string;
    pluginToolReason: string;
    pluginToolDenied: string;
    selfExtensionTitle: string;
    selfExtensionDescription: string;
  };

  // Tool error messages (used in core/tools/registry.ts)
  toolErrors: {
    userDeniedAccess: string;
    pathAccessDenied: string;
    needsAuthorization: string;
    scopedRunNoWorkspaceCommand: string;
  };

  // Mid-task queued-message staging strip above the composer
  queueStrip: {
    /** Button of a message that waits in the cloud: it runs after the ones already in the queue. */
    send: string;
    /** The same button for a message that may have run already. */
    sendAgain: string;
    /** A message's run could not be prepared; the reason and `retryAt` follow. */
    notReady: string;
    /** {time} {count} */
    retryAt: string;
    /** The same two for a round of the goal. */
    goalNotReady: string;
    /** {time} {count} */
    goalRetryAt: string;
    retryNow: string;
    /** After the reason why a message did not run. */
    conversationPaused: string;
    goalPausedToo: string;
    /** Messages in the queue wait until the person has decided about the ones that may have run. */
    waitsForDecision: string;
    /** Tooltip of a pill that waits for the end of the task */
    queuedHint: string;
    /** aria-label / tooltip of the cancel button */
    cancel: string;
    /** The messages in the queue wait for 「继续队列」, after a stop for one. */
    paused: string;
    /** The same line when the cloud could not start the first of them. */
    notStarted: string;
    /** Resumes the paused FIFO queue. */
    resume: string;
    /** Pill label: the running task reads this message after its current step. */
    steerLabel: string;
    /** Tooltip of that pill. */
    steerHint: string;
    /** Pill label: the message becomes its own turn after the task. */
    afterRunLabel: string;
    /** Button on a steering pill: wait for the end of the task instead. */
    sendAfterRun: string;
    /** Pill label in a team conversation: the lead reads it, not a member. */
    steerLabelTeam: string;
    /** Tooltip of that pill. */
    steerHintTeam: string;
    /** Pill label while the queue is paused after a Stop. */
    pausedLabel: string;
    /** Tooltip of a paused pill. */
    pausedHint: string;
    /** Paused-queue line while another task runs. */
    pausedWhileRunning: string;
  };

  reference: {
    commentToChat: string;
    addToChat: string;
    commentPlaceholder: string;
    /** {max} 占位 */
    maxReached: string;
  };

  // report_plan — inline plan card in the chat flow
  planCard: {
    title: string;
    /** Shown while the plan approval dock is waiting for the user */
    awaiting: string;
    /** Unit for the collapsed step count, e.g. "3 步" */
    stepsUnit: string;
  };

  // ask_user_question — interactive choice card
  userQuestion: {
    cardTitle: string;
    /** Header of a card the user answered by writing in the chat instead */
    repliedInChatLabel: string;
    singleSelectHint: string;
    multiSelectHint: string;
    otherOptionLabel: string;
    otherInputPlaceholder: string;
    submitButton: string;
    /** Confirm-mode submit label (plan approval two-step) */
    confirmButton: string;
    answeredLabel: string;
    submitDisabledHint: string;
    cancelledLabel: string;
    /** Pager counter, e.g. "1 / 3" — params: {current} {total} */
    pager: string;
    /** Waiting-for-answer status in the tool-call group */
    waitingForAnswer: string;
    /** Skip this question */
    skip: string;
    /** Marker appended to a skipped question's answer in the result */
    skippedMarker: string;
    /** Keyboard / interaction hint shown at the bottom of the dock */
    navHint: string;
    collapseQuestion: string;
    expandQuestion: string;
    collapsed: string;
    singleNavHint: string;
    singleChoiceKeys: string;
    multipleChoiceKeys: string;
    /** Label prefix for the question line in the settled bubble */
    qLabel: string;
    /** Label prefix for the answer line in the settled bubble */
    aLabel: string;
    /** aria-label: go to previous question */
    prevQuestion: string;
    /** aria-label: go to next question */
    nextQuestion: string;
    /** aria-label: dismiss / cancel the question */
    close: string;
    /** Header of the settled answers card (agent side) */
    yourChoiceLabel: string;
  };

  // Projects
  project: {
    sectionTitle: string;
    newTask: string;
    createProject: string;
    createTitle: string;
    createDesc: string;
    modeFromScratch: string;
    modeFromScratchDesc: string;
    modeFromConversation: string;
    modeFromConversationDesc: string;
    modeExistingFolder: string;
    modeExistingFolderDesc: string;
    nameLabel: string;
    namePlaceholder: string;
    iconLabel: string;
    descLabel: string;
    descPlaceholder: string;
    defaultsSection: string;
    defaultSkillsLabel: string;
    defaultSkillsPlaceholder: string;
    defaultMCPLabel: string;
    defaultMCPPlaceholder: string;
    /** Welcome-screen hint: "Promote {name} to a project?" */
    hintPromote: string;
    hintPromoteAction: string;
    hintPromoteDismiss: string;
    modelOverrideLabel: string;
    modelOverrideNone: string;
    detectedConfig: string;
    detectedMemory: string;
    folderConflict: string;
    suggestMigrate: string;
    settingsTitle: string;
    /** Group title of the project settings window for the project's instructions and memory. */
    knowledgeSection: string;
    /** The buttons of that group: open the instructions editor, open the memory window. */
    editInstructions: string;
    viewMemory: string;
    dangerZone: string;
    archiveProject: string;
    archiveConfirm: string;
    deleteProject: string;
    deleteConfirm: string;
    pin: string;
    unpin: string;
    editSettings: string;
    openInFinder: string;
    archive: string;
    restore: string;
    delete: string;
    archived: string;
    archivedCount: string;
    conversationCount: string;
    convertToProject: string;
    moveToProject: string;
    removeFromProject: string;
    /** "+N more" expander shown when a project has more than 5 conversations */
    showMore: string;
    /** Collapse the expanded conversation list back to the first few */
    showLess: string;
    emptyState: string;
    selectFolder: string;
    next: string;
    create: string;
    cancel: string;
    belongsToProject: string;
    projectLabel: string;
    projectNone: string;
    save: string;
  };

  // Usage Stats
  usage: {
    title: string;
    periodToday: string;
    periodWeek: string;
    periodMonth: string;
    periodAll: string;
    requests: string;
    inputTokens: string;
    outputTokens: string;
    cacheHitRate: string;
    unrecorded: string;
    unavailable: string;
    stale: string;
    bySkill: string;
    byModel: string;
    noData: string;
    heatmapTitle: string;
    dailyTitle: string;
    heatmapTooltipUsed: string;
    heatmapTooltipNoData: string;
    heatmapWeekdays: string[];
    heatmapLegendLess: string;
    heatmapLegendMore: string;
  };

  // Cloud Announcements
  announcement: {
    typeVersionUpdate: string;
    typeFeature: string;
    typeBreaking: string;
    typeGeneral: string;
    dismiss: string;
    ctaDefault: string;
  };

  // Project Rules
  projectRules: {
    title: string;
    userRules: string;
    projectMainRules: string;
    modularRules: string;
    rulesTruncated: string;
    rulesNotModifiable: string;
  };

  // Enterprise Login
  enterpriseLogin: {
    bindTitle: string;
    bindDescription: string;
    serverUrlLabel: string;
    serverUrlPlaceholder: string;
    continueButton: string;
    cancelButton: string;
    backButton: string;
    tabPassword: string;
    tabMagicLink: string;
    tabSso: string;
    webDesktopLoginButton: string;
    webDesktopLoginHint: string;
    emailLabel: string;
    emailPlaceholder: string;
    passwordLabel: string;
    passwordPlaceholder: string;
    signInButton: string;
    magicSendCodeButton: string;
    magicCodeLabel: string;
    magicCodePlaceholder: string;
    magicVerifyButton: string;
    magicSentHint: string;
    ssoCodeHint: string;
    ssoWaiting: string;
    errInvalidCredentials: string;
    errAccountPending: string;
    errAccountSuspended: string;
    errGeneric: string;
    errLoginExpired: string;
    loginCancelled: string;
    loginAgain: string;
    /** Rate-limited; interpolates {seconds} when Retry-After is available. */
    errSlowDown: string;
    /** Rate-limited fallback when no Retry-After header is present. */
    errSlowDownGeneric: string;
    /** Magic-link code has expired. */
    errExpiredToken: string;
    /** The chosen login method is not enabled on this server. */
    errMethodNotEnabled: string;
    /** New registrations are closed. */
    errRegistrationClosed: string;
    /** Email domain not in the allowlist. */
    errDomainNotAllowed: string;
    /** Malformed request (developer-facing but shown as generic client error). */
    errInvalidRequest: string;
    processing: string;
  };

  // Enterprise runtime UI (policy confirm, status badge, sign-in notice)
  enterprise: {
    organization: string;
    offline: string;
    /** Shown once after sign-in, when the organization's models are ready. `{org}` */
    modelsReady: string;
    /** Compact offline suffix shown in the status badge, e.g. "· Offline". */
    offlineBadge: string;
    policyConfirmTitle: string;
    allowOnce: string;
    // EnterpriseSection settings panel
    title: string;
    description: string;
    bindSectionTitle: string;
    bindSectionDesc: string;
    bindButton: string;
    boundStatus: string;
    instanceLabel: string;
    loginIdentityLabel: string;
    boundAtLabel: string;
    unbindConfirm: string;
    unbindButton: string;
    /** Usage lane label — org gateway (shared with model picker). */
    laneGateway: string;
    /** Usage lane label — personal API key. */
    lanePersonal: string;
    agentCatalog: {
      unavailableTitle: string;
      unavailableDescription: string;
      syncing: string;
      noMatches: string;
      empty: string;
      configured: string;
      dependenciesPending: string;
      preparing: string;
      prepareAndStart: string;
      /** `{version}` = the published Agent version. */
      configuredByAdministrator: string;
    };
    /** /me transparency panel (Settings → Enterprise → My Data). */
    meTransparency: {
      tabProfile: string;
      tabTokens: string;
      tabAudit: string;
      tabUsage: string;
      fieldName: string;
      fieldEmail: string;
      fieldDepartment: string;
      fieldRole: string;
      /** Shown when users.email is null (SSO without mailbox). */
      noEmailBound: string;
      noClients: string;
      noAudit: string;
      rangeDays: string;
      tokensIn: string;
      tokensOut: string;
      cost: string;
      unpriced: string;
      byModel: string;
      noCalls: string;
      calls: string;
      errors: string;
      laneNote: string;
    };
  };

  // Computer-use runtime status bar + screen-border overlay windows
  computerUse: {
    controlling: string;
    /** Names the conversation that owns the CU session when it is NOT the
     *  one on screen. Interpolates {title}. */
    fromConversation: string;
    /** Fallback for {title} above when the owner's title can't be resolved. */
    otherConversation: string;
    /** Interpolates {step}, e.g. "· Step {step}". */
    step: string;
    stop: string;
    /** Overlay status-bar step label, interpolates {step}, e.g. "Step {step}". */
    overlayStep: string;
    /** Overlay stop-button label. */
    stopControl: string;
    /** Overlay watchdog caption when the Host stops sending heartbeats. */
    unresponsive: string;
    /** Strip step label, interpolates {step} and {max}, e.g. "Step {step}/{max}". */
    overlayStepOf: string;
    /** Strip caption after the user took over the mouse/keyboard. */
    pausedByTakeover: string;
    /** Strip 【继续】 button. */
    resume: string;
    /** Strip 【结束】 button (replaces Stop while paused). */
    end: string;
    /** The user turn sent when 【继续】 is clicked. */
    resumePrompt: string;
    /** Run report card (proposal §4.2 "分步汇报 + 截图回看"). */
    report: {
      title: string;
      /** Interpolates {apps}. */
      titleWithApps: string;
      /** Interpolates {steps} and {verified}. */
      summary: string;
      /** Interpolates {count}. */
      consequentialCount: string;
      /** Interpolates {category}. */
      consequenceApproved: string;
      consequenceNotApproved: string;
      screenshotAlt: string;
      outcomeVerifiedChange: string;
      outcomeNoChange: string;
      outcomeAmbiguous: string;
      outcomeDone: string;
      outcomeObserved: string;
      outcomeNotExecuted: string;
      outcomeHandoff: string;
      outcomeBoundary: string;
      outcomePaused: string;
      outcomeStopped: string;
      outcomeMismatch: string;
      outcomeUnknown: string;
      outcomeError: string;
      /** Interpolates {id}. */
      targetElement: string;
      actionClick: string;
      actionType: string;
      actionKey: string;
      actionScroll: string;
      actionDrag: string;
      actionMove: string;
      actionPerform: string;
      actionActivate: string;
      actionObserve: string;
      actionScreenshot: string;
      actionListWindows: string;
      actionWait: string;
    };
    phaseChecking: string;
    phaseAwaitingApproval: string;
    phaseObserving: string;
    phaseActing: string;
    phaseVerifying: string;
    phaseBlocked: string;
    modeFull: string;
    modeStructured: string;
    modeUnsupported: string;
    modeUnknown: string;
  };

  // Cloud server: the 「连接服务器」 page, 「设置 → 云端」 and its device list, the run
  // location under the composer. Words come from the cloud PRD's concept table.
  cloud: {
    title: string;
    migrationTitle: string;
    migrationMemory: string;
    migrationSkillsAndAgents: string;
    migrationModels: string;
    migrationConnectors: string;
    migrationWebsitePermissions: string;
    migrationLocalOnly: string;
    migrationConfirm: string;
    migrationRetry: string;
    /** The list of 「要带到云端的东西」 could not be read; 「重试」 reads it again. */
    migrationReadFailed: string;
    libraryFileError: string;
    uploadHardLink: string;
    thisComputer: string;
    runLocation: string;
    computerMustBeOn: string;
    automationNeedsCloudFolder: string;
    automationCloudResults: string;
    automationConnect: string;
    automationNoFolders: string;
    folder: string;
    connectServer: string;
    installTitle: string;
    showRequirements: string;
    loadingCommands: string;
    commandsUnavailable: string;
    pairFailed: string;
    connectHint: string;
    offlineLocation: string;
    serverStatus: string;
    migrationDescription: string;
    migrationBusy: string;
    migrationFailed: string;
    requirements: string;
    commandUnix: string;
    commandWindows: string;
    dockerUsage: string;
    copy: string;
    copied: string;
    routeNote: string;
    routeUnavailable: string;
    ownAddress: string;
    ownAddressWindowsNote: string;
    address: string;
    addressPlaceholder: string;
    codeTitle: string;
    code: string;
    codePlaceholder: string;
    connect: string;
    connecting: string;
    done: string;
    connectedTo: string;
    codeExpired: string;
    codeExpiredHint: string;
    codeInvalid: string;
    addressInvalid: string;
    serverOffline: string;
    serverOfflineHint: string;
    serverTooOld: string;
    serverTooOldHint: string;
    clientTooOld: string;
    checkForUpdates: string;
    server: string;
    statusConnected: string;
    statusConnecting: string;
    statusDisconnected: string;
    autoRetrying: string;
    offlineSettings: string;
    unreachable: string;
    notConnectedHint: string;
    reconnect: string;
    notConnected: string;
    devices: string;
    deviceName: string;
    deviceType: string;
    lastSeen: string;
    pairedAt: string;
    deviceTypeDesktop: string;
    deviceTypeMobile: string;
    deviceTypeWeb: string;
    never: string;
    rename: string;
    renameLabel: string;
    renameFailed: Record<'readFailed' | 'connectionChanged' | 'targetChanged', string>;
    remove: string;
    removeConfirmTitle: string;
    removeConfirmMessage: string;
    removeThisComputerMessage: string;
    removeOthers: string;
    removeOthersConfirmTitle: string;
    removeOthersConfirmMessage: string;
    devicesReadFailed: string;
    staleList: string;
    runFailedSettingsNotSynced: string;
    writableLimit: string;
    workspaceUnreadable: string;
    runFailedNoModelConfigured: string;
    noModelConfiguredToSend: string;
    modelNotInCloud: string;
    settingsAfterSend: string;
    runFailedEventTooLarge: string;
    runFailedEventQueueFull: string;
    runFailedWatchPermissionDenied: string;
    runFailedWatchLimitReached: string;
    runFailedWatchTooLarge: string;
    runStoppedRestoredElsewhere: string;
    runFailedEnvironmentLost: string;
    runFailedTeamUnavailable: string;
    management: {
      storage: string;
      folders: string;
      backups: string;
      available: string;
      deleteConversation: string;
      deleteConversationTitle: string;
      deleteConversationMessage: string;
      low: string;
      concurrency: string;
      concurrencyHelp: string;
      concurrencySaved: string;
      autoUpdate: string;
      startUpdate: string;
      now: string;
      status: Record<'available' | 'waitingForTasks' | 'rolledBack', string>;
      // Shown when the newest release information the server confirmed is more than 30 days old.
      stale: string;
      updateErrors: Record<
        'signatureInvalid' | 'manifestOutdated' | 'downloadFailed' | 'artifactMismatch' | 'notEnoughSpace' | 'installFailed' | 'healthCheckFailed'
        | 'installCommandRequired',
        string
      >;
      autoBackupFailed: string;
      copyFailed: string;
      copyRetry: Record<'space' | 'folder' | 'permission' | 'other', string>;
      // The app closed before the file of a manual backup was in its place.
      backupNotSaved: string;
      // Told once on each other computer: {device} is the computer the change was made on.
      passwordChangedElsewhere: string;
      autoBackupMovedElsewhere: string;
      // {time} is when the change was made.
      changedAt: string;
      password: string;
      passwordHelp: string;
      passwordRemaining: string;
      passwordSet: string;
      changePassword: string;
      passwordSaved: string;
      passwordChangeCancelled: string;
      passwordSetupCancelled: string;
      passwordVerificationExpired: string;
      passwordChangedDuringVerification: string;
      passwordSaveFailed: string;
      passwordChangeFailed: string;
      backupFailed: string;
      autoBackupSettingFailed: string;
      restoreFailed: string;
      settingsFailed: string;
      updateFailed: string;
      showPassword: string;
      hidePassword: string;
      wrongPassword: string;
      invalidBackup: string;
      backupChecksumFailed: string;
      backupDatabaseTooNew: string;
      backupDatabaseInvalid: string;
      backupDecryptionFailed: string;
      backupSpaceInsufficient: string;
      backupBusy: string;
      backupFolderBusy: string;
      restoreUnconfirmed: string;
      restoreReconnect: string;
      currentPassword: string;
      createBackup: string;
      autoBackup: string;
      localBackup: string;
      restore: string;
      undoRestore: string;
      undoRestoreTitle: string;
      // {date}: when the data the undo returns to was taken.
      undoRestoreMessage: string;
    };
    cloudFolders: string;
    newCloudFolder: string;
    createFolderAction: string;
    cloudFolderName: string;
    cloudFolderNamePlaceholder: string;
    noCloudFolders: string;
    cloudFolderEmpty: string;
    /** `{reason}`: why the list of cloud folders could not be read. */
    cloudFoldersReadFailed: string;
    /** `{reason}`: why the files of a cloud folder could not be read. */
    cloudFolderFilesReadFailed: string;
    cloudFolderGone: string;
    uploadFiles: string;
    downloadToComputer: string;
    deleteCloudFolderTitle: string;
    deleteCloudFolderMessage: string;
    deleteCloudFileTitle: string;
    deleteCloudFileMessage: string;
    cloudFolderInUse: string;
    cloudFileExcluded: string;
    wordsOnlyMessage: string;
    imageEditNeedsUpdate: string;
    teamMissing: string;
    teamOfOrganization: string;
    teamLeaderMissing: string;
    teamNeedsUpdate: string;
    moveTeamLeaderMissing: string;
    savedFileNotice: string;
    scanFailed: string;
    scanFolderNotPicked: string;
    scanFolderNoAccess: string;
    scanFolderChanged: string;
    rescanFolder: string;
    estimatedSeconds: string;
    estimatedMinutes: string;
    /** Why a file of 「不上传的文件」 is left out when another file differs from it only in letter case or spelling. */
    excludedNameConflict: string;
    nameTakenByFolder: string;
    /** Why an upload into a cloud folder stopped when a file holds the name of a folder on its way. */
    nameTakenByFile: string;
    notEnoughSpace: string;
    attachmentsNotEnoughSpace: string;
    localOnlyConnectorsNotice: string;
    sendScanning: string;
    sendNoSpace: string;
    sendEmpty: string;
    sendUnavailable: string;
    useThisComputer: string;
    uploading: string;
    preparingFiles: string;
    waitingToStart: string;
    reconnectingReply: string;
    stoppingTask: string;
    resendStop: string;
    mayHaveRun: string;
    mayHaveRunInCloud: string;
    mayHaveRunElsewhere: string;
    openThatConversation: string;
    handedToDevice: string;
    serverSpaceLow: string;
    switchLocation: string;
    runRetrying: string;
    runCompleted: string;
    saveAll: string;
    savedResults: string;
    automationReadFailed: string;
    automationRetryHint: string;
    automationRefusedHint: string;
    certificateFailed: string;
    /** A failed run of a conversation in the cloud; the reason is in the conversation. */
    runFailed: string;
    /** Why a move of a conversation between this computer and the cloud did not happen (`moveFailureText`). */
    moveNotEnoughSpace: string;
    moveServerSpaceLow: string;
    moveConversationGone: string;
    moveInProgress: string;
    moveFileChangesUnfinished: string;
    moveUnavailable: string;
    moveFailed: string;
    /** Why a conversation is still in the cloud after 「移回这台电脑」. `{device}` is `moveBackByDevice`, or nothing. */
    moveBackNoSpace: string;
    moveBackElsewhere: string;
    moveBackMessageDecided: string;
    moveBackStopped: string;
    moveBackContinued: string;
    moveBackExpired: string;
    moveBackReclaimed: string;
    moveBackDeleted: string;
    moveBackByDevice: string;
    queuedShort: string;
    uploadFailed: string;
    uploadSourceChanged: string;
    /** A new task on its way to a server this computer is not connected to, and what became of it. */
    sendsOnceConnected: string;
    sendContinuesOnceConnected: string;
    runNotConfirmed: string;
    runNotConfirmedYet: string;
    tooManyUploads: string;
    taskOfOtherServer: string;
    uploadAgain: string;
    taskNotRun: string;
    sendMessage: string;
    cancelSending: string;
    messageNotSent: string;
    messageNotReturned: string;
    messageSending: string;
    messageSendsOnceConnected: string;
    messageCheckedOnceConnected: string;
    messageWaitsForRun: string;
    messageReturning: string;
    messageReturnUnconfirmed: string;
    messageNotRun: string;
    messageUnsent: string;
    messageFilesMissing: string;
    editAndSend: string;
    messageReceived: string;
    messageStateChanged: string;
    rerunChanged: string;
    rerunFilesChanged: string;
    rerunFilesGone: string;
    taskLeftCloud: string;
    stoppedRunHadEnded: string;
    moveUnsentMessages: string;
    runOnThisComputer: string;
    putBackInComposer: string;
    otherConversationKept: string;
    otherConversationNotDeleted: string;
    ranTaskNotDeleted: string;
    taskContinuedElsewhere: string;
    taskRanThenDeleted: string;
    handedOverThenDeleted: string;
    runHereConfirmTitle: string;
    runHereConfirmMessage: string;
    runHereOfflineTitle: string;
    runHereOfflineMessage: string;
    runHereAnyway: string;
    keepWaitingForServer: string;
    failedUnexpected: string;
    requestStopped: string;
    requestStoppedIn: string;
    cloudFileGone: string;
    waitingApproval: string;
    waitingLocalStep: string;
    waitingLogin: string;
    waitingLoginSite: string;
    waitingVerification: string;
    waitingVerificationSite: string;
    waitingPayment: string;
    waitingOutcome: string;
    waitingQuestion: string;
    allowOnce: string;
    approvalOffline: string;
    waitReading: string;
    waitUnavailable: string;
    approvalPath: string;
    approvalSite: string;
    approvalTopSite: string;
    approvalFrameSite: string;
    approvalBrowserAction: Record<
      'click' | 'fill' | 'select' | 'keyboard' | 'navigate' | 'upload_file' | 'batch' | 'execute_js'
      | 'handle_dialog' | 'download' | 'request_user_verification' | 'retain_tab' | 'close_tab' | 'create_tab'
      | 'list_tabs' | 'get_tabs' | 'snapshot' | 'find' | 'get_dialog' | 'wait_for' | 'extract_text' | 'extract_table'
      | 'scroll' | 'query_js' | 'screenshot' | 'screenshot_full_page' | 'connection_status' | 'get_downloads'
      | 'start_recording' | 'stop_recording', string
    >;
    approvalFolder: string;
    approvalOverwrite: string;
    approvalDelete: string;
    waitingOutcomeHint: string;
    outcomeStopHint: string;
    externalRequest: string;
    externalAction: string;
    viewTechDetails: string;
    retryStepConfirmTitle: string;
    retryStepConfirmMessage: string;
    localStepHint: string;
    readDeviceFile: string;
    controlComputer: string;
    deny: string;
    alreadyHandled: string;
    taskListFailed: string;
    deleteConversationUnreachable: string;
    deleteConversationElsewhere: string;
    deleteConversationOffline: string;
    renameOffline: string;
    renameWhileMoving: string;
    deletingConversation: string;
    /** The delete waits for the messages of the conversation that are on their way to this computer. */
    deletingConversationWaits: string;
    cancelDeleteConversation: string;
    conversationDeletedElsewhere: string;
    confirmCompleted: string;
    retryStep: string;
    stopTask: string;
    needsActionSection: string;
    loadingConversationName: string;
    conversationNameUnavailable: string;
    needsActionCount: string;
    needsActionExpandMore: string;
    needsActionCollapse: string;
    waitingGoalBlocked: string;
    waitingSaveLocation: string;
    missingFolderPath: string;
    runningShort: string;
    locationCloudTooltip: string;
    locationCloudOfflineTooltip: string;
    allLocations: string;
    otherDeviceMenuDisabled: string;
    otherDeviceLocation: string;
    otherComputer: string;
    otherDeviceDisabled: string;
    otherDeviceUnknown: string;
    otherDeviceOffline: string;
    savedAsideNotice: string;
    keptFileNotice: string;
    missingFolderPrompt: string;
    chooseSaveLocation: string;
    saveToComputer: string;
    /** The title of the files a write-back left in the cloud. */
    notWrittenBackCount: string;
    moveToCloud: string;
    moveToDevice: string;
    /** Shown while a move waits for the step in progress to finish; the move can be cancelled. */
    waitingToMoveToCloud: string;
    waitingToMoveToDevice: string;
    cancellingMoveToDevice: string;
    takeBackToDevice: string;
    /** Above the composer of a conversation that nobody writes, beside 「取回到这台电脑」. */
    takeBackAfterRestore: string;
    takeBackAfterRestoreInCloud: string;
    takeBackFromDevice: string;
    /** The conversation changed between the page and the request. */
    takeBackChanged: string;
    takeBackDeleted: string;
    allowRemoteControl: string;
    allowRemoteControlHelp: string;
    accessibilityRequired: string;
    takeoverAction: string;
    takeoverDone: string;
    takeoverHint: string;
    takeoverLoading: string;
    reloginLoading: string;
    takeoverDonePending: string;
    takeoverSwitchFocus: string;
    takeoverScreenAlt: string;
    takeoverInputLabel: string;
    takeoverFailed: string;
    browserLogins: string;
    browserLoginsEmpty: string;
    browserLoginsReadFailed: string;
    browserLoginSite: string;
    browserLoginSavedAt: string;
    browserLoginClear: string;
    browserLoginClearConfirmTitle: string;
    browserLoginInvalid: string;
    browserLoginRelogin: string;
  };

  // Written by the server: tool results it records for a run and the texts
  // of its notifications to the person.
  cloudRun: {
    commandInterrupted: string;
    commandOutputBefore: string;
    commandNoOutput: string;
    toolInterrupted: string;
    browserPageClosed: string;
    outcomeConfirmed: string;
    notifyDone: string;
    notifyFailed: string;
    notifyGoalPaused: string;
    notifyApproval: string;
    notifyQuestion: string;
    notifyLocalStep: string;
    handoffConversationTooLarge: string;
    handoffQueuedDeviceInput: string;
    deviceOutcomeUnknown: string;
    movedToCloud: string;
    movedToDevice: string;
    takenToDevice: string;
    localCopyTitle: string;
    stepNotExecuted: string;
    expertUnfinished: string;
    expertWrote: string;
    expertStepsDone: string;
    expertStepsLeft: string;
    localDispatchUnavailable: string;
    deviceFileTooLarge: string;
    notifyLogin: string;
    notifyVerification: string;
    notifyPayment: string;
    notifyOutcome: string;
  };

  // Tool runtime result strings (execute() returns/success/error messages).
  // These are UI-facing: rendered in ToolCallsGroup and also fed back to the
  // LLM, so they go through i18n (resolved at execution time by the current
  // locale) rather than being hardcoded in either language. See CLAUDE.md §1.
  voiceInput: {
    title: string;
    description: string;
    enable: string;
    enableDesc: string;
    language: string;
    languageDesc: string;
    langAuto: string;
    langZh: string;
    langEn: string;
    langYue: string;
    langJa: string;
    langKo: string;
    modelTitle: string;
    modelDesc: string;
    modelChecking: string;
    modelMissing: string;
    modelReady: string;
    modelDownloading: string;
    modelProgress: string;
    modelError: string;
    download: string;
    retry: string;
    cancel: string;
    deleteModel: string;
    deleted: string;
    source: string;
    sourceAuto: string;
    sourceMirror: string;
    sourceHuggingface: string;
    runtimeMissing: string;
    unavailable: string;
    errNetwork: string;
    errHttp: string;
    errIntegrity: string;
    errStorage: string;
    errUnknown: string;
    micTitle: string;
    micDesc: string;
    micGranted: string;
    micDenied: string;
    micNotDetermined: string;
    micUnknown: string;
    openSystemSettings: string;
    start: string;
    stop: string;
    cancelRecording: string;
    recording: string;
    transcribing: string;
    setupTitle: string;
    setupBody: string;
    setupGoto: string;
    setupDownloading: string;
    later: string;
    pendingHint: string;
    insert: string;
    discard: string;
    errPermission: string;
    errNoDevice: string;
    errInterrupted: string;
    errEmpty: string;
    errNoSpeech: string;
    errTranscribe: string;
    errBusy: string;
  };
  toolResult: {
    /** background_command_output / stop_background_command results */
    backgroundCommand: {
      noCommands: string;
      listHeader: string;
      earlierOutputDropped: string;
      noOutput: string;
      outputTail: string;
      stopRequested: string;
      alreadyFinished: string;
    };
    team: {
      invalidInput: string;
      unavailableAgents: string;
      builtinTeamReadOnly: string;
      pluginTeamReadOnly: string;
      saved: string;
      approvalOn: string;
      approvalOff: string;
      saveFailed: string;
    };
    // Shared value fragments reused across tools.
    valueNone: string;
    valueNever: string;
    statusActive: string;
    statusPaused: string;
    /** Locale-appropriate separator for joining inline lists of items. */
    listSeparator: string;
    // manage_goal (goal mode)
    goal: {
      noConversation: string;
      invalidAction: string;
      /** Only the main conversation (not a delegated expert) may manage the goal. */
      deniedSubagent: string;
      /** Scheduled / trigger / IM / read-only conversations. */
      deniedAutomated: string;
      /** create / edit / pause / resume need a run started by the user's own message. */
      deniedNeedsHuman: string;
      /** {min} {rounds} */
      deniedBlockTooEarly: string;
      noGoal: string;
      missingObjective: string;
      missingEvidence: string;
      missingReason: string;
      /** A live goal already exists. {objective} */
      alreadyExists: string;
      /** {phase} */
      invalidTransition: string;
      staleRevision: string;
      /** The person changed or replaced the goal after the calling run started. */
      replacedByPerson: string;
      /** {objective} */
      created: string;
      /** {objective} */
      edited: string;
      paused: string;
      resumed: string;
      /** Resume was asked for a goal that is already working. */
      alreadyRunning: string;
      completed: string;
      /** {reason} */
      blocked: string;
      /** {objective} {phase} {rounds} {maxRounds} */
      status: string;
      phaseActive: string;
      phasePaused: string;
      phaseBlocked: string;
      phaseComplete: string;
    };
    // report_plan / update_memory / todo_write / log_task_completion
    memory: {
      // reportPlanTool
      /** User approved the plan. */
      planApproved: string;
      /** Plan approval timed out or was cancelled. */
      planTimeout: string;
      /** A plan approval already timed out in this task; the plan is not asked again. */
      planAwaitingUser: string;
      /** User rejected the plan. */
      planRejected: string;
      /** A tool that changes something was called before the user approved the plan. */
      planGateBlocked: string;
      /** The plan has a step without text; nothing was recorded. */
      planStepsInvalid: string;
      /** Plan recorded (no steps). */
      planRecorded: string;
      /** Plan recorded with N steps. {count} */
      planRecordedSteps: string;
      /** IM channel: plan recorded, ask the user for approval in text. {count} */
      planImApprovalNeeded: string;
      /** Plan-approval card header. */
      planApprovalHeader: string;
      /** Strict-team variants of the approval card (先确认分工). */
      planApprovalHeaderTeam: string;
      planApprovalQuestionTeam: string;
      planApproveLabelTeam: string;
      planRejectLabelTeam: string;
      planApprovedTeam: string;
      /** Plan-approval card question (rendered after step list). */
      planApprovalQuestion: string;
      /** Approve option label. */
      planApproveLabel: string;
      /** Reject option label. */
      planRejectLabel: string;
      // updateMemoryTool
      /** Memory cleared. {count} */
      memoryClearedCount: string;
      /** Error: delete requires filename. */
      errDeleteNeedsFilename: string;
      memoryDeleted: string;
      updateFailed: string;
      /** Error: edit requires filename. */
      errEditNeedsFilename: string;
      /** Error: edit requires content. */
      errEditNeedsContent: string;
      /** Error: memory not found. */
      errFilenameNotFound: string;
      unreadable: string;
      invalid: string;
      invalidFilename: string;
      invalidMemoryType: string;
      memoryBlocked: string;
      memoryUpdateError: string;
      memoryConflict: string;
      /** Memory updated. {type}, {name}, {filename}, optional {lock} */
      memoryUpdated: string;
      /** Error: append content cannot be empty. */
      errAppendContentEmpty: string;
      /** Memory saved. {type}, {name}, {filename}, optional {lock} */
      memorySaved: string;
      privateMemoryName: string;
      /** Security note appended when credential-shaped content was redacted before saving. {labels} */
      memoryRedactionNote: string;
      // todoWriteTool
      /** Error: no active session. */
      errNoActiveSession: string;
      /** Error: items list required. */
      errItemsRequired: string;
      /** Created N todo items. {n} */
      todosCreated: string;
      /** Error: content required. */
      errContentRequired: string;
      /** Todo item added. {content}, {id} */
      todoAdded: string;
      /** Error: todo_id required. */
      errTodoIdRequired: string;
      /** Error: todo item not found. {id} */
      errTodoNotFound: string;
      /** Todo item updated. {content}, {status} */
      todoUpdated: string;
      /** No tasks in the current plan. */
      todosEmpty: string;
      /** Details section header (includes IDs). */
      todosDetailHeader: string;
      /** Error: unknown action. {action} */
      errUnknownAction: string;
      // logTaskCompletionTool
      /** Task logged. */
      taskLogged: string;
    };
    // manage_scheduled_task / manage_trigger / manage_file_watch
    automation: {
      // scheduled task
      errMissingTaskName: string;
      errMissingPrompt: string;
      errMissingFrequency: string;
      /** {name}, {id} */
      errDuplicateTask: string;
      errTimeHourRange: string;
      errTimeMinuteRange: string;
      errDayOfWeekRange: string;
      /** {name}, {id}, {frequency}, {nextRun} */
      taskCreated: string;
      listEmptyAll: string;
      /** {status} */
      listEmptyFiltered: string;
      /** {icon}, {name}, {id}, {frequency}, {nextRun}, {runs} */
      listItem: string;
      /** {count}, {lines} */
      listHeader: string;
      errMissingTaskId: string;
      /** {id} */
      errTaskNotFound: string;
      /** {name}, {id} */
      taskUpdated: string;
      /** {name}, {id} */
      taskDeleted: string;
      /** {name} */
      taskAlreadyPaused: string;
      /** {name}, {id} */
      taskPaused: string;
      /** {name} */
      taskAlreadyActive: string;
      /** {name}, {id}, {nextRun} */
      taskResumed: string;
      /** {action} */
      errUnknownAction: string;
      // trigger
      errMissingTriggerName: string;
      /** {name}, {id} */
      errDuplicateTrigger: string;
      errFileNeedsPath: string;
      errCronNeedsInterval: string;
      /** {name} */
      triggerCreatedHeader: string;
      /** {type} */
      triggerTypeLine: string;
      sourceFile: string;
      sourceCron: string;
      /** {path} */
      watchPathLine: string;
      /** {events} */
      watchEventsLine: string;
      /** {pattern} */
      fileFilterLine: string;
      /** {seconds} */
      pollIntervalLine: string;
      /** {endpoint} */
      httpEndpointLine: string;
      /** For a trigger on the server: its address is copied on the automation page. */
      httpEndpointOnPage: string;
      /** A cloud task was given a folder outside its cloud folder. */
      cloudFolderOnly: string;
      externalTriggerCmd: string;
      sampleMessage: string;
      capReadTools: string;
      capSafeTools: string;
      capFull: string;
      capCustom: string;
      /** {label} */
      capLevelLine: string;
      /** Capability level is controlled by the user in the trigger settings UI. */
      triggerCapabilityUiNotice: string;
      /** {filter} */
      filterLine: string;
      /** {value} */
      debounceLine: string;
      /** {seconds} */
      debounceSeconds: string;
      debounceOff: string;
      /** {list} */
      allowCommandsLine: string;
      /** {list} */
      allowPathsLine: string;
      /** {list} */
      allowToolsLine: string;
      triggerListEmptyAll: string;
      /** {status} */
      triggerListEmptyFiltered: string;
      /** {path} */
      triggerSourceFileLabel: string;
      /** {seconds} */
      triggerSourceCronLabel: string;
      /** {endpoint} */
      triggerSourceHttpLabel: string;
      /** {icon}, {name}, {id}, {source}, {filterType}, {lastRun}, {runs} */
      triggerListItem: string;
      /** {count}, {lines} */
      triggerListHeader: string;
      errMissingTriggerId: string;
      /** {id} */
      errTriggerNotFound: string;
      /** {name}, {id} */
      triggerUpdated: string;
      /** {name}, {id} */
      triggerDeleted: string;
      /** {name} */
      triggerAlreadyPaused: string;
      /** {name}, {id} */
      triggerPaused: string;
      /** {name} */
      triggerAlreadyActive: string;
      /** {name}, {id} */
      triggerResumed: string;
      // file watch
      fwListEmpty: string;
      fwStatusRunning: string;
      fwStatusEnabled: string;
      fwStatusDisabled: string;
      /** {status}, {id}, {path}, {pattern}, {event}, {prompt} */
      fwListItem: string;
      /** {count}, {lines} */
      fwListHeader: string;
      fwErrAddNeeds: string;
      /** {id}, {path} */
      fwRuleCreated: string;
      fwErrRemoveNeeds: string;
      /** {id} */
      fwRuleRemoved: string;
      fwErrToggleNeeds: string;
      /** {id} */
      fwRuleToggled: string;
      /** {action} */
      fwUnknownAction: string;
    };
    // use_skill / delegate_to_agent / save_agent / request_workspace
    agent: {
      // use_skill
      /** use_skill / skill_view: the organization's skill blacklist names this skill, so it cannot be used. {skillName} */
      skillBlockedByPolicy: string;
      skillMissing: string;
      skillUnavailable: string;
      skillSample: string;
      skillInvalidPath: string;
      skillInvalidViewPath: string;
      skillFileMissing: string;
      skillFileUnknown: string;
      skillViewEmpty: string;
      skillViewMissing: string;
      /** Skill loaded. {name}, {description} */
      skillLoaded: string;
      /** Context line appended after skillLoaded. {context} */
      skillContextLine: string;
      /** Line appended after skillLoaded (and optional context); the skill instructions follow it. */
      skillInstructionsFollow: string;
      // delegate_to_agent
      /** Error: agent not found. {agentName}, {available}, {presetList} */
      errAgentNotFound: string;
      errNotTeamMember: string;
      /** Team run hit its hand-off cap (teamRunBounds). */
      errDispatchCapReached: string;
      /** Member blocked after consecutive failed hand-offs. */
      errMemberBlocked: string;
      /** Declared artifacts missing after the member finished (define-done check). */
      errExpectedFilesMissing: string;
      delegateNoToolCallsNote: string;
      /** Member stopped before finishing; appended to the hand-off result. {reason} */
      delegateStoppedNote: string;
      /** Human label per non-completed stop reason (exhaustive by construction). */
      stopReasonLabel: Record<Exclude<SubagentStopReason, 'completed'>, string>;
      /** The user addressed the member mid-run; verbatim instructions appended to the hand-off result. */
      delegateUnconfirmedInstructionsNote: string;
      delegateUserInstructionsNote: string;
      /** Error: must specify agent_name or type. */
      errMustSpecifyAgent: string;
      // save_skill / save_agent (createSaveItemTool)
      /** Word for "skill" used in labels/messages. */
      labelSkill: string;
      /** Word for "agent" used in labels/messages. */
      labelAgent: string;
      /** Error: invalid name. {label}, {name} */
      errInvalidName: string;
      /** Error: invalid fixed tool declaration. {field} */
      errInvalidAgentTools: string;
      /** Error: the role card names tools that do not exist. {names} */
      errUnknownAgentTool: string;
      /** Error: nothing written — the avatar is neither a built-in icon reference nor a single emoji. */
      errInvalidAvatar: string;
      /** Error: nothing written — a `files` path has a segment that is not a plain name (see agentTools `isPlainPathSegment`). {p} */
      errUnsafeFilePath: string;
      /**
       * Error: nothing written — a `files` entry names the manifest itself,
       * which is written only from `content` (checked). {p}, {fileName}
       */
      errFileIsManifest: string;
      /** Error: nothing written — `files[index]` is not a {path, content} pair of strings with a non-empty path. {index} */
      errInvalidFileEntry: string;
      /**
       * Error: save_agent wrote nothing — the AGENT.md frontmatter does not
       * read back (via the registry's parser) with the identity it must carry,
       * or cannot be read at all. Tells the model to resend plain YAML. {name}
       */
      errAgentFrontmatterInvalid: string;
      /**
       * Error: nothing written — the name belongs to a built-in or plugin item,
       * or to another item whose name differs only in letter case (the same
       * folder on macOS / Windows). {label}, {name}
       */
      errNameInUse: string;
      /**
       * Error: nothing written — an item with this name already exists and the
       * call did not pass `overwrite: true`. Tells the model to pass it only
       * when the user asked to change that item. {label}, {name}
       */
      errItemExists: string;
      /**
       * Error: nothing written — the frontmatter `name` in the manifest differs
       * from the name parameter (the registry keys items by the frontmatter
       * name). {label}, {name}, {found}, {fileName}
       */
      errManifestNameMismatch: string;
      /** Attached-files section header + list. {list} */
      savedFileList: string;
      /** Success: skill saved. {label}, {name}, {filePath}, {fileList} */
      skillSaved: string;
      /** Success: agent saved. {label}, {name}, {filePath}, {fileList} */
      agentSaved: string;
      // request_workspace
      /** Workspace selected by user. {result} */
      workspaceSelected: string;
      /** User cancelled workspace selection. */
      workspaceCancelled: string;
    };
    // run_agent_batch pure helpers (aggregateBatchResults / runWithConcurrency / runWithTimeout)
    orchestration: {
      /** Error: tasks must be a non-empty array. */
      errTasksRequired: string;
      /** Error: tasks supports at most 16 items. */
      errTasksTooMany: string;
      /** Error: task description at index i cannot be empty. {i} */
      errTaskEmpty: string;
      /** Error: agent not found in batch task. {i}, {agentName}, {available}, {presetList} */
      errBatchAgentNotFound: string;
      errBatchNotTeamMember: string;
      errBatchDispatchCapReached: string;
      errBatchMemberBlocked: string;
      errBatchExpectedFilesMissing: string;
      /** Activity label when a sub-agent calls a tool. {toolName} */
      activityCalling: string;
      /** Timeout error message for runWithTimeout. */
      errTimeout: string;
      /** Cancellation error message for runWithConcurrency cancelled slots. */
      errCancelled: string;
      /** aggregateBatchResults header. {total}, {successCount}, {failCount} */
      batchHeader: string;
      /** aggregateBatchResults section title. {n}, {label} */
      batchSectionTitle: string;
      /** Marks a batch task whose member did not finish. {reason} */
      batchStoppedSuffix: string;
      /** aggregateBatchResults failure prefix. {text} */
      batchFailPrefix: string;
      /** Appended to a member result that made zero tool calls (team leader review). */
      batchNoToolCallsNote: string;
      batchUserInstructionsNote: string;
      /** Structured path: could not parse JSON. */
      errJsonParseFailed: string;
      /** Structured path: missing required fields. {fields} */
      errMissingFields: string;
    };
    // recall / read_memory
    recall: {
      memoryReadFailed: string;
      /** Restraint note appended to private memory content. */
      privateMemoryNote: string;
      /** Suffix on a private-memory recall line. */
      privateMemorySuffix: string;
      /** {count} */
      invalidQuery: string;
      sectionMemories: string;
      /** {count} */
      sectionTasks: string;
      /** {title}, {id}, {count}, {time} */
      convLine: string;
      /** {title}, {count}, {time} */
      untitled: string;
      /** {count} */
      sectionConversations: string;
      /** {count} */
      sectionConversationHits: string;
      /** {title}, {id}, {time}, {snippet} (the match, plain text) */
      convHitLine: string;
      /** One page of a conversation: {title}, {id}, {from}, {to}, {total} (segments) */
      convReadHeader: string;
      convReadUser: string;
      /** {role}: a later segment of a long message */
      convReadContinued: string;
      convReadAssistant: string;
      /** {count}: characters of the message still to come */
      convReadTruncated: string;
      /** {id}, {offset}: how to ask for the next page */
      convReadNext: string;
      convReadEnd: string;
      /** {id} */
      convReadNotFound: string;
      /** {title} */
      convReadEmpty: string;
      /** {offset}, {total} */
      convReadOffsetBeyond: string;
      /** IM run with a sender not in the channel's non-empty allowlist: a conversation is not read */
      convReadNotAllowed: string;
      /** Run of a trigger whose source is an IM channel: a conversation is not read, whoever sent the message */
      convReadNotAllowedImTrigger: string;
      /** Either case above: appended to a keyword search, which matched titles only */
      convSearchTitlesOnly: string;
      /** The full-text catalog search failed: appended to a keyword search, which matched titles only */
      convSearchFailed: string;
      /** {query} */
      noResultsQuery: string;
      noResultsEmpty: string;
      errFilenameEmpty: string;
      notFound: string;
    };
    // test_skill_trigger / improve_skill_description (eval tools)
    skillEval: {
      errNoQueries: string;
      /** {passed}, {total}, {rate} */
      overviewLine: string;
      errInvalidJson: string;
      /** {description} */
      allPassed: string;
      /** {error} */
      errLlmFailed: string;
    };
    // skill_manage (install / create)
    skill: {
      errInstallNeedsSource: string;
      /** Suffix appended to an ALREADY_EXISTS installer message. */
      overwriteHint: string;
      /** {error} */
      installFailed: string;
      /** {count}, {files} */
      skippedNote: string;
      /** {count}, {files} — symlinks the copy refused, NOT hidden files. */
      skippedLinksNote: string;
      /** {path} — the folder at `source` is itself a symlink. */
      symlinkRootRefused: string;
      /** {name}, {count}, {skippedNote}, {linksNote} */
      installed: string;
      /** {name}, {path} */
      draftProposed: string;
      /** {name}, {path} */
      skillCreated: string;
      /** {name} — the organization's policy blocks this skill name; no skill was written under it. */
      policyDenied: string;
      /**
       * Error: create wrote nothing — the name belongs to a built-in, plugin
       * (disabled included) or enterprise skill, to another skill or folder
       * whose name differs only in letter case (the same folder on macOS /
       * Windows), or to a folder already in this workspace's skills dir.
       * {name}
       */
      errNameInUse: string;
      /**
       * Error: create wrote nothing — one of the user's skills already has
       * this name. Points the model at patch / edit for a change the user
       * asked for. {name}
       */
      errSkillExists: string;
    };
    // manage_mcp_server
    system: {
      /** Appended to an unknown-tool error. {names} */
      unknownToolAvailable: string;
      /** Error: action=search requires query. */
      errSearchNeedsQuery: string;
      /** No MCP server matched the query. {query} */
      searchNoResults: string;
      /** Env-var needed note fragment. {envList} */
      searchEnvNote: string;
      /** Configurable-argument needed note fragment. {argList} */
      searchArgNote: string;
      /** Search results header. {count}, {lines} */
      searchResults: string;
      /** Error: action=install requires name. */
      errInstallNeedsName: string;
      /** MCP server not found. {name} */
      errInstallNotFound: string;
      /** Install failed. {error} */
      installFailed: string;
      /** Error: action=ensure requires name. */
      errEnsureNeedsName: string;
      /** Ensure available failed. {error} */
      ensureFailed: string;
      /** First-party capability has no setup surface. {name} */
      errSetupNotSupported: string;
      /** First-party capability setup was opened. */
      capabilitySetupOpened: string;
      /** First-party capability setup completed for the requesting task. */
      capabilitySetupReady: string;
      /** First-party capability setup was cancelled by the user. */
      capabilitySetupCancelled: string;
      /** Error: action=add_custom requires name. */
      errAddCustomNeedsName: string;
      /** Error: action=add_custom requires url. */
      errAddCustomNeedsUrl: string;
      /** Add custom MCP service failed. {error} */
      addCustomFailed: string;
      /** Unknown action. {action} */
      errUnknownAction: string;
      // --- mcpDiscovery.ts: built-in MCP catalog + install/connect result messages ---
      /** Built-in MCP catalog: server descriptions keyed by server name. */
      mcpCatalog: Record<string, string>;
      /** MCP env-var config hints keyed by env-var name. */
      mcpEnvHints: Record<string, string>;
      /** Labels for configurable positional args, keyed by `${serverName}.${argIndex}`. */
      mcpArgLabels: Record<string, string>;
      /** Out-of-app setup notes keyed by server name (e.g. install a Chrome extension). */
      mcpSetupHints: Record<string, string>;
      /** Generic unknown-error fallback for MCP connect failures. */
      mcpUnknownError: string;
      /** Server connected. {name}, {count} */
      mcpConnected: string;
      /** Server reconnected. {name}, {count} */
      mcpReconnected: string;
      /** Server connect failed. {name}, {error} */
      mcpConnectFailed: string;
      /** Install needs env vars. {name}, {hints} */
      mcpNeedsEnvVars: string;
      /** Install is missing a configurable positional argument. {name}, {label} */
      mcpMissingArg: string;
      /** Installed and connected. {name}, {count} */
      mcpInstalledConnected: string;
      /** Installed but connect failed. {name}, {error} */
      mcpInstallConnectFailed: string;
      /** name and url are both required. */
      mcpNameUrlRequired: string;
      /** Invalid URL format. {url} */
      mcpInvalidUrl: string;
      /** Added-server tool-list fragment. {tools} */
      mcpAddedToolList: string;
      /** Added and connected. {name}, {count}, {toolList} */
      mcpAddedConnected: string;
      /** Added but connect failed. {name}, {error} */
      mcpAddConnectFailed: string;
      /** Not found in built-in registry. {name} */
      mcpNotInRegistry: string;
      /** Install needs config. {name}, {hints} */
      mcpNeedsConfig: string;
      /** Server was explicitly disabled by the user. {name} */
      mcpDisabled: string;
    };
    // projectRules.ts: rule-bundle headers/markers, ABU.md template, /init results
    projectRules: {
      /** User-rules truncation marker appended to the rules text (LLM reads it). */
      userRulesTruncated: string;
      /** Combined-rules truncation marker. */
      rulesTruncated: string;
      /** User-rules bundle header (### heading + source path). */
      userRulesHeader: string;
      /** Project-rules bundle header. */
      projectRulesHeader: string;
      /** Modular-rules bundle header. */
      modularRulesHeader: string;
      /** Full ABU.md starter template written by /init (user-editable file). */
      abuTemplate: string;
      /** ABU.md already exists. */
      abuAlreadyExists: string;
      /** Created ABU.md template. */
      abuTemplateCreated: string;
      /** Failed to create ABU.md. {error} */
      abuCreateFailed: string;
      /** Created rules directory. */
      rulesDirCreated: string;
      /** Failed to create rules directory. {error} */
      rulesDirCreateFailed: string;
    };
    // web_search / http_fetch
    web: {
      /** No API key configured (non-SearXNG). */
      invalidSearch: string;
      errNoApiKey: string;
      /** No SearXNG URL configured. */
      errNoSearxngUrl: string;
      /** No search results found. {query} */
      noResults: string;
      /** Search results header. {count}, {lines} */
      searchResults: string;
      /** Search error. {error} */
      searchError: string;
    };
    // generate_image / process_image
    media: {
      /** No image-generation backend configured in Settings → Image Generation. */
      errNoImageBackend: string;
      /** API returned no image data. */
      errNoImageData: string;
      /** edit_image: another call sent this edit and its result is not known here. */
      editSubmitted: string;
      /** Image saved. {path} */
      imageSaved: string;
      /** Revised prompt suffix. {prompt} */
      revisedPrompt: string;
      /** process_image: unknown action. {action} {valid} */
      errUnsupportedAction: string;
      /** process_image failed. {error} */
      errProcessImage: string;
      /** process_image succeeded. {path} */
      imageProcessed: string;
      /** Hint appended to HTTP errors when the backend baseUrl is a
       *  Volcengine chat endpoint (/api/coding/) instead of the image
       *  endpoint — the exact shape the V41 migration produced from a legacy
       *  chat-endpoint config, which 404s with an empty body. {url} */
      hintVolcChatEndpoint: string;
      errRefNotSupported: string;
      errTooManyRefs: string;
      errRefTooLarge: string;
      errRefUnsupportedType: string;
      errRefRead: string;
      refsUsed: string;
      /** Generic hint appended to 404/401 errors: check baseUrl, image model
       *  (doubao-seedream series for Volcengine), and API key. */
      hintCheckImageBackend: string;
      hintVolcLimit: string;
      hintVolcLimitModel: string;
      hintVolcLimitEndpoint: string;
      hintVolcModelNotOpen: string;
      hintVolcOverdue: string;
      hintVolcSensitive: string;
      hintVolcBadKey: string;
    };
    // create_todo
    todo: {
      /** Error: title cannot be empty. */
      errTitleEmpty: string;
      /** Todo proposal placed in inbox. {title} */
      proposalAdded: string;
    };
    // skill_manage, save_agent and update_soul in a cloud task
    library: {
      skillsFromNextMessage: string;
      /** The files kept changing while the tool ran, so nothing was written. */
      conflict: string;
    };
    // tool_search
    toolSearch: {
      /** No tool matched the query. {query} */
      noResults: string;
      /** Parameter schema label (used in result formatting). */
      schemaLabel: string;
      /** Results header and footer. {count}, {results} */
      resultsFound: string;
    };
    // capability_snapshot — read-only inventory of currently usable tools
    capabilitySnapshot: {
      /** Report header. {mode}, {computerUse}, {activeCount}, {unavailableCount} */
      header: string;
      /** Active tools section label. */
      activeSectionLabel: string;
      /** Unavailable tools section label. */
      unavailableSectionLabel: string;
      /** Shown when there are no unavailable tools. */
      noneUnavailable: string;
      /** Active tool line. {name}, {source}, {note} (note may be an empty string) */
      activeLine: string;
      /** Unavailable tool line. {name}, {source}, {reasons} */
      unavailableLine: string;
      /** Source label: builtin tool. */
      sourceBuiltin: string;
      /** Source label: MCP server tool. {server} */
      sourceMcp: string;
      /** Reason: Labs experiment gated off. {experimentId} */
      reasonLabsGated: string;
      /** Reason: MCP server disabled by the user. {server} */
      reasonMcpDisabled: string;
      /** Reason: MCP server not connected. {server}, {status} */
      reasonMcpNotConnected: string;
      /** Reason: MCP server connection error. {server}, {error} */
      reasonMcpError: string;
      /** Reason: filtered as a duplicate of Abu's built-in browser. {server} */
      reasonDuplicateBrowser: string;
      /** Reason: blocked by enterprise policy. {reason} */
      reasonPolicyDenied: string;
      /** Note: this active tool still needs enterprise policy confirmation at call time. {reason} */
      notePolicyConfirm: string;
      /** Note: concurrency safety depends on the call's input (e.g. run_command). */
      noteConcurrencyInputDependent: string;
      /** Note: computer-use tool exists but isn't enabled in Settings yet. */
      noteComputerUseDisabled: string;
      /** Permission mode display label. */
      permissionModeStandard: string;
      permissionModeSmart: string;
      permissionModeAutonomous: string;
      /** Computer use enabled/disabled display label. */
      computerUseOn: string;
      computerUseOff: string;
    };
    // ask_user_question — validation errors and result formatting
    askUserQuestion: {
      /** Error: questions array length must be 1–4. {received} */
      errQuestionsLength: string;
      /** Error: question {idx} header cannot be empty. */
      errHeaderEmpty: string;
      /** Error: question {idx} header "{header}" exceeds 12 chars (current: {len}). */
      errHeaderTooLong: string;
      /** Error: question {idx} question text cannot be empty. */
      errQuestionEmpty: string;
      /** Error: question {idx} multiSelect must be boolean. {received} */
      errMultiSelectType: string;
      /** Error: question {idx} options length must be 2–4. {received} */
      errOptionsLength: string;
      /** Error: question {idx} options[{j}].label cannot be empty. */
      errOptionLabelEmpty: string;
      /** Internal error: toolCallId not injected. */
      errNoToolCallId: string;
      /** User cancelled or timed out. */
      cancelled: string;
      /** Header line for the answers result. */
      answersHeader: string;
      /** The user wrote in the chat instead of choosing; `{text}` is the message. */
      repliedInChat: string;
    };
    // update_soul
    updateSoul: {
      /** Error: content cannot be empty. */
      errContentEmpty: string;
      /** Soul updated successfully. */
      updated: string;
      /** Update failed. {error} */
      updateFailed: string;
    };
    // read_file's document reading (core/tools/fileRead)
    fileRead: {
      /** The PDF needs a password to open. */
      pdfPasswordProtected: string;
      /** The PDF reader could not open the file. {detail} */
      pdfDamaged: string;
      /** The PDF reader itself raised an error that is not about the file. {detail} */
      pdfReaderFailed: string;
      /** A limit (time, output size) stopped the PDF reader before it answered. {detail} */
      pdfReaderStopped: string;
      /**
       * The bundled Python program did not do its work: it could not start, a library is missing, it
       * crashed or raised, or it printed no answer that can be used. The message of the error read_file
       * reports as `Error reading file: …`. {detail}
       */
      readerFailed: string;
      /*
       * Fixed notes in the {detail} of the reader and encoder faults, for what happened to a bundled
       * program. What the program printed itself stays as it printed it.
       */
      /** A Python library the bundled program imports is missing. {library} */
      pythonLibraryMissing: string;
      /** The bundled Python was not found. */
      pythonMissing: string;
      /** The run of the bundled program returned nothing. */
      programGaveNoAnswer: string;
      /** The bundled program was stopped at its time limit. {seconds} */
      programRanTooLong: string;
      /** The bundled program printed more than a command may print. */
      programAnswerTooLarge: string;
      /** The bundled program printed something that is not JSON. */
      programAnswerNotJson: string;
      /** The bundled program printed JSON of a form it never answers with. */
      programAnswerUnknown: string;
      /** The bundled program ended with this exit code and printed no error. {code} */
      programExitCode: string;
      /** The file is over the document reader's input limit. {name}, {size}, {limit} */
      tooLarge: string;
      /** A picture file the viewer could not open. {detail} */
      pictureUnopenable: string;
      /** A .docx/.xlsx/.pptx that could not be opened. {detail} */
      officeDamaged: string;
      /** A .docx/.xlsx/.pptx that is an encrypted (password-protected) package. */
      officePasswordProtected: string;
      officeTooLarge: string;
      /** A .docx/.pptx that holds an older binary Office file. {ext}, {format} */
      officeOldFormat: string;
    };
    // read_file / write_file / edit_file
    file: {
      /** Non-vision model image skip note. {path}, {mediaType} */
      imageSkipNoVision: string;
      /** File held open by another program, so the write could not land. {path} */
      errFileHeldByAnotherApp: string;
      errFileHeldCheckHint: string;
      /** Display names for the application tokens the Host reports. */
      docCheckApps: Record<string, string>;
      docCheckUnsupported: string;
      docCheckUnknown: string;
      docCheckNotOpen: string;
      docCheckOpenUnsaved: string;
      docCheckOpenSaved: string;
      docCheckSameNameElsewhere: string;
      /** File locked by another agent. {path} */
      errFileLocked: string;
      /** write_file refused to overwrite a file this agent has not read, or that changed since it read it. {path} */
      errWriteNeedsRead: string;
      /** delete_file succeeded — moved to OS Trash. {path} */
      movedToTrash: string;
      /** delete_file failed — fail-closed, nothing was deleted. {error} */
      trashFailed: string;
      /** delete_file hard-refused a catastrophic target (filesystem root / home dir) — fail-closed, nothing was deleted. {path} */
      deleteRefusedCatastrophic: string;
      /** Why a delete in a cloud task was refused: the path is a folder the task itself runs in. {path} */
      deleteEnvRoot: string;
    };
    // apply_patch
    patch: {
      /** First line of a successful result; one line per file section follows. */
      applied: string;
      /** " (+{added} −{deleted})" appended to an updated or moved file's line. */
      counts: string;
      /** {path}, {counts} */
      updatedLine: string;
      /** {path}, {lines} */
      addedLine: string;
      /** {path} — the file went to the Trash. */
      deletedLine: string;
      /** {from}, {to}, {counts} */
      movedLine: string;
      /** The patch envelope could not be parsed. {error} */
      errParse: string;
      /** An Update or Delete section names a file that is not there. {path} */
      errFileNotFound: string;
      /** An Add section (or a Move destination) names a file that already exists. {path} */
      errAddExists: string;
      /** A hunk's context does not match the file. {path}, {error} */
      errContext: string;
      /** Writing failed after the patch applied in memory. {error} */
      errApply: string;
    };
    // send_file (IM outbound media)
    im: {
      /** send_file used outside an IM channel. */
      sendFileNotInIM: string;
      /** send_file missing path argument. */
      sendFileNeedsPath: string;
      /** send_file target file not found. {path} */
      sendFileNotFound: string;
      /** send_file target is a directory, not a file. {path} */
      sendFileNotAFile: string;
      /** send_file rejected an oversized file. {size}, {max} */
      sendFileTooLarge: string;
      /** send_file: current platform can't deliver files. {platform} */
      sendFileUnsupported: string;
      /** send_file succeeded. {fileName} */
      sendFileSuccess: string;
      /** send_file failed. {error} */
      sendFileError: string;
      /** send_file hit the platform's transient rate limit (ret=-2). */
      sendFileRateLimited: string;
    };
    // present_files (turn deliverables)
    present: {
      /** The list is empty or longer than the limit. {max} */
      countOutOfRange: string;
      /** First line of a rejected call. */
      nothingPresented: string;
      /** Rejection reason: relative path without a workspace, or a `~` path. */
      needsAbsolutePath: string;
      /** Rejection reason: the read-path check did not allow the path. */
      notAuthorized: string;
      /** Rejection reason: nothing exists at the path. */
      notFound: string;
      /** Rejection reason: the path is not a regular file. */
      notAFile: string;
      /** Header above the paths that passed in a rejected call. */
      theseWereFine: string;
      /** Last line of a rejected call. */
      fixAndRetry: string;
    };
    // show_widget / read_me — inline visualization tool
    widget: {
      /** Error: title cannot be empty. */
      errTitleEmpty: string;
      /** Error: widget_code cannot be empty. */
      errWidgetCodeEmpty: string;
      /** Error: loading_messages must have 1-4 entries. {received} */
      errLoadingMessagesLength: string;
      /** Error: loading_messages[{idx}] must be a non-empty string. */
      errLoadingMessageEntry: string;
      /** Error: widget_code exceeds the ~1MB size budget. */
      errWidgetCodeTooLarge: string;
      /** Error: widget_code contains a document wrapper tag (doctype/html/head/body). */
      errFullDocument: string;
      /** Error: widget_code references localStorage/sessionStorage (unavailable in the sandbox). */
      errStorageApi: string;
      /** Error: widget_code uses position:fixed (breaks auto-sizing). */
      errPositionFixed: string;
      /** Error: widget_code contains a <form> element. */
      errFormElement: string;
      /** Success: widget rendered. {title} */
      rendered: string;
    };
    // commandSafety — injection reason strings and danger-level labels
    commandSafety: {
      // hasCommandInjection — Unix/cross-platform injection reasons
      injSemicolonRm: string;
      injPipeRm: string;
      injAmpRm: string;
      injOrRm: string;
      injSubstRm: string;
      injBacktickRm: string;
      injSemicolonSudo: string;
      injPipeSudo: string;
      injEvalArbitrary: string;
      injExecReplace: string;
      injDevTcpSource: string;
      injProcessSubstitution: string;
      injBashInteractive: string;
      injNcReverseShell: string;
      injPythonSocket: string;
      injPythonOsSystem: string;
      injPythonSubprocess: string;
      injPerlSystem: string;
      injRubySystem: string;
      injIfsBypass: string;
      injBraceExpand: string;
      injNestedVarSubst: string;
      injDevTcpRedirect: string;
      injBase64Pipe: string;
      injEchoPipeShell: string;
      injPrintfPipeShell: string;
      // hasCommandInjection — Windows-specific injection reasons
      injWinPipeDel: string;
      injWinPipeFormat: string;
      injWinAmpFormat: string;
      injWinSemicolonRemoveItem: string;
      injWinSemicolonRi: string;
      injWinSemicolonErase: string;
      injWinPsEncodedCmd: string;
      injWinPsEncodedCmdShort: string;
      injWinPsHidden: string;
      injWinPsNoProfile: string;
      injWinCmdDel: string;
      // getDangerLevelLabel — danger level display labels
      levelBlock: string;
      levelDanger: string;
      levelWarn: string;
      levelSafe: string;
      // DANGEROUS_PATTERNS — block tier
      blockRmRoot: string;
      blockRmHome: string;
      blockRmRootWild: string;
      blockRmHomeWild: string;
      blockSudoRmRoot: string;
      blockDdSda: string;
      blockDdNvme: string;
      blockDdDisk: string;
      blockMkfs: string;
      blockForkBomb: string;
      blockSilentBg: string;
      blockCatSshKey: string;
      blockCatAwsCreds: string;
      blockWriteSshKeys: string;
      blockWriteShellRc: string;
      // DANGEROUS_PATTERNS — danger tier
      dangerRmRf: string;
      dangerRmWild: string;
      dangerGitPushForce: string;
      dangerGitResetHard: string;
      dangerGitCleanF: string;
      dangerGitCheckoutDot: string;
      dangerChmod777: string;
      dangerChmodR777: string;
      dangerCurlPipeSh: string;
      dangerCurlPipePython: string;
      dangerPipBreakSystem: string;
      dangerNpmForce: string;
      dangerBashCRm: string;
      dangerShCRm: string;
      dangerXargsRm: string;
      dangerFindDelete: string;
      dangerFindExecRm: string;
      dangerSynthesizeInput: string;
      dangerDriveWindow: string;
      // DANGEROUS_PATTERNS — warn tier
      warnSudo: string;
      warnRm: string;
      warnGitPush: string;
      warnNpmPublish: string;
      warnBrewUninstall: string;
      warnPipUninstall: string;
      warnAptRemove: string;
      warnAptPurge: string;
      warnMvDevNull: string;
      warnTruncate: string;
      warnShred: string;
      warnKill9: string;
      warnKillall: string;
      warnPkill: string;
      warnSystemctlStop: string;
      warnLaunchctl: string;
      // WIN_DANGEROUS_PATTERNS — block tier
      winDelRecursiveDrive: string;
      winFormatDisk: string;
      winRegDeleteSystem: string;
      winOverwritePhysicalDisk: string;
      winDiskpart: string;
      winBcdedit: string;
      winCipherWipe: string;
      winBlockPsProfile: string;
      winRundll32: string;
      winRegsvcs: string;
      winRegasm: string;
      winInstallUtil: string;
      winMavinject: string;
      winMshtaVbscript: string;
      winMshtaJavascript: string;
      winFodhelper: string;
      winCertutilEncode: string;
      // WIN_DANGEROUS_PATTERNS — danger tier
      winDelRecursive: string;
      winRmdirRecursive: string;
      winPsRemoveItemRecurse: string;
      winPsRiRecurse: string;
      winRegDelete: string;
      winRegExport: string;
      winRegSave: string;
      winPsBypassPolicy: string;
      winInvokeWebExec: string;
      winInvokeExpression: string;
      winCertutilDecode: string;
      winCertutilUrlcache: string;
      winBitsadmin: string;
      winMshta: string;
      winWmicProcessCreate: string;
      winWmicOsDelete: string;
      winCscriptExec: string;
      winWscriptExec: string;
      winTakeownRecurse: string;
      winIcaclsGrantAll: string;
      winNetshWlanKey: string;
      winVssDeleteShadows: string;
      // WIN_DANGEROUS_PATTERNS — warn tier
      winDelFile: string;
      winRmdirDir: string;
      winPsRemoveItem: string;
      winPsRi: string;
      winPsErase: string;
      winPsClearContent: string;
      winPsClearRecycleBin: string;
      winRunas: string;
      winTaskkillForce: string;
      winNetStop: string;
      winScDelete: string;
      winSchtasksDelete: string;
      winTakeown: string;
      winIcacls: string;
      winRegAdd: string;
      winWmic: string;
      winNetshFirewall: string;
      winNetshAdvFirewall: string;
    };
    // computer (computerTools.ts) — AX/screenshot/input action results and errors
    computer: {
      /** Computer Use is disabled by the user-facing hard gate. */
      errDisabled: string;
      /** Background tasks cannot request or use Computer Use. */
      errBackgroundUnavailable: string;
      /** OS permission probe failed. {msg} */
      errPermissionProbeFailed: string;
      errPermissionRelaunch: string;
      errModelUnsupported: string;
      errModelUnknown: string;
      /** A specifically requested app has no visible target window. {app} */
      errTargetUnavailable: string;
      /** launch_app: no installed application by that name. {app} */
      launchAppNotInstalled: string;
      /** launch_app: started, but its window has not appeared yet. {app} */
      launchAppNoWindowYet: string;
      /** launch_app: started; window candidates follow. {app} */
      launchAppLaunched: string;
      /** launch_app: was already running and brought forward; window candidates follow. {app} */
      launchAppActivated: string;
      /** No target selector was supplied for a window operation. */
      errTargetRequired: string;
      /** No visible window matched the supplied selector. */
      errTargetNotFound: string;
      /** More than one visible window matched; select a returned WindowRef. */
      errTargetAmbiguous: string;
      /** The opaque WindowRef is invalid or expired. */
      errWindowRefStale: string;
      /** Coordinate input is not bound to the latest screenshot. */
      errScreenshotStale: string;
      /** Secure desktop or another protected surface needs the user. */
      errManualHandoff: string;
      /** Separately authorized whole-screen read was denied. */
      errScreenReadDenied: string;
      /** Main-process Computer Use authorization failed. {msg} */
      errAuthorizationFailed: string;
      /** Every computer action must declare whether it has a consequential outcome. */
      errConsequenceRequired: string;
      /** Consequential operations need a concise user-visible summary. */
      errConsequenceDetailRequired: string;
      /** Mutating actions require a fresh state_id from get_app_state. */
      errStateRequired: string;
      /** state_id is stale, expired, or already consumed. */
      errStateStale: string;
      /** The target identity no longer matches the observation. */
      errStateTargetChanged: string;
      /** A write action is already running for this Computer Use run. */
      errActionInFlight: string;
      /** The host progress/safety controller stopped the run. */
      errRunStopped: string;
      /** Consequential actions require a specific, machine-checkable effect. */
      errWeakConsequenceVerification: string;
      progressRecover: string;
      progressStopped: string;
      ambiguousSideEffectStopped: string;
      /** Native input returned an ambiguous failure and must not be retried automatically. {msg} */
      errActionAmbiguous: string;
      actionNotExecuted: string;
      actionNotExecutedHandoff: string;
      actionNotExecutedHandoffPhysicalInput: string;
      actionNotExecutedStopped: string;
      actionNotExecutedReobserveFailed: string;
      /** Platform boundaries the user must clear; the helper marked the refusal non-retryable. {msg} */
      boundarySecureDesktop: string;
      boundaryHigherIntegrity: string;
      boundaryInputLease: string;
      boundaryDpiUnaware: string;
      boundaryInputBlocked: string;
      boundaryRemoteSessionDisconnected: string;
      boundarySessionZero: string;
      /** The user took over mouse/keyboard mid-action; the run pauses and can be resumed by replying. */
      userTakeoverPaused: string;
      /** Invalid state/effect protocol input. {reason} */
      errStateProtocol: string;
      /** Observation state header. {stateId} */
      stateHeader: string;
      /** Automatic post-action verification result. {status}, {stateId} */
      verificationResult: string;
      /** A modal appeared during post-action verification. {formatted} */
      screenshotMaskedWindows: string;
      verificationModal: string;
      /** Office reports that desktop editing is unavailable until activation. */
      officeEditingUnavailable: string;
      verificationObservationChanged: string;
      verificationObservationUnchanged: string;
      verificationObservationUnavailable: string;
      verificationChangedNoExpectation: string;
      verificationUnchangedNoExpectation: string;
      verificationUnavailableNoExpectation: string;
      verificationExpectationSatisfied: string;
      verificationExpectationNotSatisfied: string;
      verificationExpectationUnverifiable: string;
      verificationLegacyWeak: string;
      /** formatAxElements: no interactive elements found. */
      noInteractiveElements: string;
      /** screenshot: current model has no vision capability (bilingual). zh half. */
      errNoVision: string;
      /** scroll on Windows: needs a screenshot the model cannot use; scroll through focus + PageDown instead. */
      errNoVisionScrollWindows: string;
      /** activate_app: missing app parameter. */
      errActivateNeedsApp: string;
      /** activate_app success. {name} */
      activateSuccess: string;
      /** activate_app failure. {msg} */
      errActivateFailed: string;
      /** get_app_state: AX tree truncated note. */
      axTreeTruncated: string;
      /** get_app_state: modal boundary note. */
      axTreeModal: string;
      /** get_app_state: AX tree header. {app}, {count}, {visited}, {note}, {formatted} */
      axTreeHeader: string;
      /** get_app_state: AX tree fetch failed. {msg} */
      axTreeFailed: string;
      /** get_app_state: operation hint appended to AX tree (vision path). */
      axSuffixVision: string;
      /** get_app_state: screenshot section header (vision path). */
      axScreenshotSeparator: string;
      /** get_app_state: operation hint (non-vision path). */
      axSuffixNoVision: string;
      /** click: AXPress succeeded. {elemId} */
      clickAxSuccess: string;
      /** click: AXPress failed, fallback to element center. {msg}, {cx}, {cy} */
      clickAxFallbackCenter: string;
      /** click: AXPress failed, fallback to caller-supplied coords. {msg}, {x}, {y} */
      clickAxFallbackCoords: string;
      /** click: AXPress failed, no fallback coords available. {msg} */
      errClickAxNoFallback: string;
      /** click: element_id provided but no active AX session. */
      errClickNoSession: string;
      /** click: no element_id and no x,y coordinates. */
      errClickNeedsCoords: string;
      /** scroll: element in AX session, scrolled at element center. {dir}, {amt}, {elemId}, {cx}, {cy} */
      scrollAtElement: string;
      /** scroll: element_id not in current snapshot. {elemId} */
      errScrollElemNotFound: string;
      /** scroll: no element_id and no x,y coordinates. */
      errScrollNeedsCoords: string;
      /** type: AXSetValue succeeded. {elemId} */
      typeAxSuccess: string;
    /** Windows replaces the value with guarded keystrokes, so it must not claim otherwise. */
    typeAxSuccessWindows: string;
      /** type: AXSetValue failed, fallback to keyboard. {msg} */
      typeAxFallback: string;
      /** perform_action: missing action_name. */
      errPerformNeedsActionName: string;
      /** perform_action: no active AX session. */
      errPerformNoSession: string;
      /** perform_action: succeeded. {elemId}, {actionName} */
      performSuccess: string;
      /** perform_action: failed. {msg} */
      errPerformFailed: string;
      /** ax_click: no active AX session. */
      errAxClickNoSession: string;
      /** ax_click: AXPress succeeded. {elemId} */
      axClickSuccess: string;
      /** ax_click: AXPress failed, fallback to pixel click. {msg}, {x}, {y} */
      axClickFallback: string;
      /** ax_click: AXPress failed, no coords fallback. {msg} */
      errAxClickFailed: string;
      /** ax_type: no active AX session. */
      errAxTypeNoSession: string;
      /** ax_type: AXSetValue succeeded. {elemId} */
      axTypeSuccess: string;
      axTypeSuccessWindows: string;
      /** ax_type: AXSetValue failed, fallback to keyboard. {msg} */
      axTypeFallback: string;
      /** Screen recording permission denied (bilingual). zh half. */
      errNoScreenRecording: string;
      /** Windows: accessibility requires elevation (bilingual). zh half. */
      errWindowsControlUnavailable: string;
      /** macOS: accessibility permission denied (bilingual). zh half. */
      errMacOSNeedsAccessibility: string;
    };
  };
}
