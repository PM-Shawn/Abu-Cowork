import type { ToolDefinition, UserQuestionPayload, UserQuestionResult } from '../../../types';
import type { PlannedStep } from '../../../types/execution';
import { useTaskExecutionStore } from '../../../stores/taskExecutionStore';
import { getPlanMode, setPlanMode } from '../../agent/planMode';
import { requestUserQuestion } from '../../agent/permissionBridge';
import { useWorkspaceStore } from '../../../stores/workspaceStore';
import { appendTaskLog, type TaskCategory } from '../../agent/taskLog';
import { TOOL_NAMES } from '../toolNames';
import { oldDefault, PRIVATE_MEMORY_NAME, PRIVATE_MEMORY_DESCRIPTION, type MemoryType } from '../../memdir/types';
import { getI18n, format } from '../../../i18n';

// ── Plan-mode approval (B1) ─────────────────────────────────────────────────

/** Build a single approve/reject question presenting the plan steps for approval. */
export function buildPlanApprovalPayload(steps: string[], options?: { team?: boolean }): UserQuestionPayload {
  const t = getI18n().toolResult.memory;
  const stepList = steps.map((s, i) => `${i + 1}. ${s}`).join('\n');
  // Strict team (先确认分工): the card says what it is — the leader's split,
  // waiting for the go-ahead — instead of the generic plan-approval copy.
  const team = options?.team === true;
  return {
    // Destructive approval: require the explicit confirm button — a single
    // stray click must not launch the plan.
    confirm: true,
    questions: [
      {
        header: team ? t.planApprovalHeaderTeam : t.planApprovalHeader,
        question: `${stepList}\n\n${team ? t.planApprovalQuestionTeam : t.planApprovalQuestion}`,
        multiSelect: false,
        options: team
          ? [{ label: t.planApproveLabelTeam }, { label: t.planRejectLabelTeam }]
          : [{ label: t.planApproveLabel }, { label: t.planRejectLabel }],
      },
    ],
  };
}

/**
 * True only if the user explicitly selected the approve option.
 *
 * `approveLabel` must be the SAME label that was rendered in the card (i.e. the
 * one baked into the payload at build time). The dock returns the payload's
 * option label verbatim, so matching against a freshly re-resolved i18n label
 * would break if the UI locale changed between building the card and reading
 * the answer. Callers pass the payload's own approve label; the default is only
 * a convenience for same-locale unit tests.
 */
export function interpretPlanApproval(
  result: UserQuestionResult | null,
  approveLabel: string = getI18n().toolResult.memory.planApproveLabel,
): boolean {
  if (!result) return false;
  return result.answers[0]?.selected.includes(approveLabel) ?? false;
}

/**
 * High-risk operation keywords (heuristic). report_plan steps are natural-language
 * and user-facing (no tool names), so we match destructive / mutating / outbound
 * verbs to decide whether a plan needs explicit approval before execution. Tunable;
 * lean inclusive for safety — a borderline approval prompt is cheaper than an
 * unreviewed destructive run. Read-only verbs (查看/搜索/分析/list/read…) are absent
 * on purpose so pure-research plans never trigger.
 */
export const PLAN_RISK_KEYWORDS: readonly string[] = [
  // zh — destructive / mutating
  '删除', '删掉', '移动', '移到', '覆盖', '替换', '重命名', '改名', '清空', '清除',
  '卸载', '格式化', '重置', '丢弃', '抹除',
  // zh — outbound / execution
  '发送', '上传', '推送', '安装', '执行命令', '运行命令',
  // en (matched lowercase)
  'delete', 'remove', 'move', 'overwrite', 'replace', 'rename', 'clear',
  'uninstall', 'format', 'reset', 'discard', 'erase', 'send', 'upload', 'push', 'install',
];

/**
 * Noun compounds that contain a risky verb as a substring but describe a data
 * object, not an action ("查看安装包" is read-only). A keyword occurrence fully
 * contained inside one of these spans is ignored; any occurrence outside them
 * still triggers. Deliberately excludes executables (安装程序 / installer):
 * "运行安装程序" DOES execute an installer, and the gate leans inclusive —
 * a borderline approval prompt is cheaper than an unreviewed destructive run.
 */
export const PLAN_RISK_NOUN_EXCEPTIONS: readonly string[] = [
  '安装包', '安装目录', '安装文件',
  'installation package',
];

/** All [start, end) spans where an exception noun occurs in `text`. */
function exceptionSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const noun of PLAN_RISK_NOUN_EXCEPTIONS) {
    const n = noun.toLowerCase();
    let idx = text.indexOf(n);
    while (idx !== -1) {
      spans.push([idx, idx + n.length]);
      idx = text.indexOf(n, idx + 1);
    }
  }
  return spans;
}

/** True if any plan step mentions a high-risk operation (heuristic — see PLAN_RISK_KEYWORDS). */
export function planHasRiskySteps(steps: string[]): boolean {
  if (!Array.isArray(steps)) return false;
  return steps.some((s) => {
    const text = String(s).toLowerCase();
    const spans = exceptionSpans(text);
    return PLAN_RISK_KEYWORDS.some((kw) => {
      const k = kw.toLowerCase();
      let idx = text.indexOf(k);
      while (idx !== -1) {
        const end = idx + k.length;
        // Span-containment instead of substring-stripping: stripping corrupted
        // neighbors ("uninstaller" minus "installer" left "un ", losing the
        // "uninstall" match). An occurrence merely overlapping a span still counts.
        const contained = spans.some(([s0, e0]) => idx >= s0 && end <= e0);
        if (!contained) return true;
        idx = text.indexOf(k, idx + 1);
      }
      return false;
    });
  });
}

/**
 * A plan approval that already timed out in this team task (or this run,
 * outside a task) is not asked again: nobody answered the first one, and each
 * resubmission used to cost another ten-minute wait. The key is dropped when
 * a plan is approved; a new task starts with a new key.
 */
const planApprovalTimedOut = new Set<string>();

export const reportPlanTool: ToolDefinition = {
  name: TOOL_NAMES.REPORT_PLAN,
  description: 'Report and maintain the task execution plan. Call this BEFORE starting a multi-step task, and update it frequently: mark a step in_progress right before you work on it, and completed immediately after you finish it (do not batch completions). Always send the COMPLETE list of steps every call (full replacement — partial updates are not supported). Skip this for single-step or purely conversational tasks. Describe steps in plain business language — do not mention tool names.',
  inputSchema: {
    type: 'object',
    properties: {
      steps: {
        type: 'array',
        description: 'Complete array of ALL plan steps (existing + new). Replaces the entire plan every call.',
        items: {
          type: 'object',
          properties: {
            content: { type: 'string', description: 'User-facing step description in plain business language (no tool names). Concise.' },
            status: {
              type: 'string',
              enum: ['pending', 'in_progress', 'completed'],
              description: 'pending: not started | in_progress: currently working (at most ONE step) | completed: finished',
            },
            owner: { type: 'string', description: 'Who does this step. When leading a team, the exact name of the team member responsible (set it on every step); omit otherwise.' },
          },
          required: ['content'],
        },
      },
    },
    required: ['steps'],
  },
  execute: async (input, context) => {
    const t = getI18n().toolResult.memory;
    const steps = (input.steps as Array<{ content: string; status?: string; owner?: string }>) ?? [];
    const hasSteps = Array.isArray(steps) && steps.length > 0;
    const stepTexts = steps.map((s) => {
      const owner = typeof s.owner === 'string' ? s.owner.trim() : '';
      return owner ? `${s.content} @${owner}` : s.content;
    });

    // Write-side discipline warnings: compare the incoming steps against the
    // PRIOR landed plan and append English self-correction hints to the tool
    // result the model reads. Must run BEFORE landPlannedSteps() overwrites
    // the prior plan, or the "changed" diff below would always read 0.
    const buildWarnings = (): string => {
      if (!hasSteps) return '';
      const loopId = context?.loopId;
      const exec = loopId ? useTaskExecutionStore.getState().getExecutionByLoopId(loopId) : undefined;
      const priorByIndex = new Map((exec?.plannedSteps ?? []).map((s) => [s.index, s.status]));
      const warnings: string[] = [];
      if (steps.length < 3) warnings.push('Warning: Small plan (<3 steps). This task might not need a plan.');
      else if (steps.length > 10) warnings.push('Warning: Large plan (>10 steps). Keep the plan focused and actionable.');
      let changed = 0;
      steps.forEach((s, i) => {
        const status = (s.status as PlannedStep['status']) ?? 'pending';
        const prior = priorByIndex.get(i + 1);
        if (prior !== undefined && prior !== status) changed++;
      });
      if (changed > 3) warnings.push('Warning: Updated many steps at once. Mark steps one at a time as you progress.');
      return warnings.length ? '\n\n' + warnings.join('\n') : '';
    };

    // Land the plan on the loop's execution so the progress panel shows it.
    // Called only for plans the user can act on — approved or approval-free.
    // A rejected/timed-out plan must NOT reach the panel (the user just said
    // no to exactly these steps). Full replace: the model owns per-step status
    // declaratively, so every call overwrites the whole plan (no progress guard).
    const landPlannedSteps = () => {
      const loopId = context?.loopId;
      if (!loopId || !hasSteps) return;
      const store = useTaskExecutionStore.getState();
      const exec = store.getExecutionByLoopId(loopId);
      if (!exec) return;
      store.setPlannedSteps(exec.id, steps.map((s, i): PlannedStep => {
        const owner = typeof s.owner === 'string' ? s.owner.trim().slice(0, 80) : '';
        return {
          index: i + 1,
          description: s.content,
          status: (s.status as PlannedStep['status']) ?? 'pending',
          ...(owner ? { owner } : {}),
        };
      }));
    };

    // Plan approval (B1, auto-trigger): when a plan contains high-risk steps
    // (move/delete/overwrite/send/install…), require user approval BEFORE writes
    // are unlocked — no manual toggle needed; safe/read-only plans pass straight
    // through unchanged. Also honors an explicitly-set 'planning' mode (e.g. a
    // future manual toggle). On the gate: setPlanMode('planning') makes the tool
    // gate (toolExecutor) block writes until the user decides. Approve →
    // 'approved' (writes unlocked); reject/timeout → stay 'planning' (read-only)
    // so the agent revises and re-submits report_plan. The approval helpers only
    // deal in step text, so they get `stepTexts` regardless of the declarative
    // per-step status carried alongside.
    const convId = context?.conversationId;
    const planMode = convId ? getPlanMode(convId) : 'off';
    // Once the user has approved this conversation's plan, subsequent report_plan
    // calls (frequent status updates) must NOT re-trigger approval — otherwise a
    // risky plan re-prompts and re-locks writes on every progress update.
    // Strict teams (先确认分工) always go through the approval card — a prompt-only
    // "wait for the user" rule is not honoured reliably by smaller models.
    // Unattended runs (scheduled / trigger: interactionMode 'background') have
    // nobody to click the card — it would only render for the active
    // conversation and time out after 10 minutes with plan mode locked. The
    // schedule's own permission tier governs those runs instead.
    const strictTeam = context?.teamRequirePlanApproval === true && context?.interactionMode !== 'background';
    const needsApproval = hasSteps && planMode !== 'approved' && (planHasRiskySteps(stepTexts) || planMode === 'planning' || strictTeam);
    // IM channels have no interactive approval card: blocking on the desktop
    // dialog would stall the turn until timeout while the remote user never sees
    // it. Instead, record the plan and instruct the model to present it and ask
    // for approval in its text reply, then stop — the user's next message
    // resumes the conversation. Risky writes remain gated by the channel's
    // capability tier (dangerous commands stay blocked regardless).
    if (convId && context?.imReplyTarget && needsApproval) {
      setPlanMode(convId, 'planning');
      return format(t.planImApprovalNeeded, { count: steps.length });
    }
    if (convId && context?.toolCallId && needsApproval) {
      setPlanMode(convId, 'planning');
      const timeoutKey = context.teamTaskId ?? context.loopId;
      if (timeoutKey && planApprovalTimedOut.has(timeoutKey)) return t.planAwaitingUser;
      const payload = buildPlanApprovalPayload(stepTexts, { team: strictTeam });
      // Read the approve label off the payload we just built so the match is
      // immune to a UI-locale switch during the await below (the dock echoes
      // back the payload's own option label, not a freshly-resolved one).
      const approveLabel = payload.questions[0].options[0].label;
      const result = await requestUserQuestion(context.toolCallId, convId, payload);
      if (interpretPlanApproval(result, approveLabel)) {
        if (timeoutKey) planApprovalTimedOut.delete(timeoutKey);
        setPlanMode(convId, 'approved');
        const warnings = buildWarnings();
        landPlannedSteps();
        return (strictTeam ? t.planApprovedTeam : t.planApproved) + warnings;
      }
      if (result === null) {
        if (timeoutKey) planApprovalTimedOut.add(timeoutKey);
        return t.planTimeout;
      }
      // A bare rejection carries no feedback — instructing the model to
      // "revise and resubmit" made it re-pop an identical approval card with
      // no words in between. Make it talk to the user first.
      return t.planRejected;
    }

    if (!hasSteps) {
      return t.planRecorded;
    }
    const warnings = buildWarnings();
    landPlannedSteps();
    return format(t.planRecordedSteps, { count: steps.length }) + warnings;
  },
  isConcurrencySafe: false,
};

export const updateMemoryTool: ToolDefinition = {
  name: TOOL_NAMES.UPDATE_MEMORY,
  description: `Save or update persistent memory. **Check <memory-index> in the system prompt before calling**: if a memory on the same topic already exists, choose edit to overwrite or delete to remove it — do not create duplicate entries.

## Four actions
- append (default): Write a new memory. Use only when there is no similar topic in the index.
- edit: Overwrite an existing memory by filename (use when the user changes their mind or adds Why/How).
- delete: Delete an outdated memory by filename (use when information conflicts and the new value is more appropriate).
- clear: Clear all memories (rarely used — only when the user explicitly requests it).

## 4 memory types
- user — User role, goals, knowledge level, long-term preferences. Example: user is a data team PM; prefers concise replies.
- feedback — User corrections or confirmations. Body structure: **rule + Why + How to apply**.
  - Example (correction): rule=don't use echo to write files; Why=Chinese text may be garbled; How=use the Write tool instead
  - Example (confirmation): rule=split refactoring into one-type-per-commit; Why=easier to trace back; How=follow this in future refactors
- project — Project progress, key decisions, TODOs, constraints. Body structure: **fact + Why + How to apply**.
- reference — Pointers to external resources (boards/docs/channel links).

## Do NOT save
- One-off task results ("X generated" / "translation done"), temporary state ("tests passed" / "port occupied")
- Derivable information (project paths, code patterns — readable from the project or grep)
- Small talk, greetings, one-off queries (weather, ad-hoc calculations)
- Content already covered in the project rules file (.abu/ABU.md)

Even if the user explicitly says "remember this list", ask first: which parts are *surprising and useful in the future*? Only save those.

## Check before writing (avoid duplicates / handle conflicts)
Scan <memory-index> first and handle based on the relationship between existing memory and new information:
- **New topic** (no similar entry in index) → append
- **Conflicting information** (same fact with different value, e.g. "user is Xiao Bao" → "user is Xiao Bai") → edit to overwrite the old entry, or delete then append. **Never leave two contradictory memories coexisting**.
- **Supplementary information** (original entry lacks Why/How, new conversation fills it in) → edit to complete the old entry, do not write a parallel new one.
- **Complete duplicate** → skip.

Three questions to judge: ①Conflict or supplement? ②Will coexistence confuse a future agent? ③Is the user's latest message changing a previous preference? Any "yes" → use edit/delete, not append.

## private flag + description writing (important)
Pass \`private: true\` when saving sensitive information such as ID numbers/bank cards/phone numbers/salary/medical/undisclosed business data. **For private memories, description must only state the "topic", not the "specific value"** — because description appears in the MEMORY.md index which is injected into every conversation's system prompt.
- ✅ description="personal ID number" / "ICBC account" / "this month's salary"
- ❌ description="ID 110105..." / "card 6228... PIN xxx"
Keep ordinary user preferences/work habits non-private; description can be more detailed to facilitate automatic reference each turn.`,
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        description: 'Operation type: append (write new, default) / edit (overwrite single entry) / delete (delete single entry) / clear (clear all)',
        enum: ['append', 'edit', 'delete', 'clear'],
      },
      filename: {
        type: 'string',
        description: 'Memory filename (required for edit and delete). The [filename](filename) part from a <memory-index> index line.',
      },
      name: { type: 'string', description: 'Memory name (required for append, optional for edit)' },
      content: { type: 'string', description: 'Memory content (required for append and edit)' },
      description: { type: 'string', description: 'One-sentence description (optional for append and edit; defaults to first 80 chars of content)' },
      type: {
        type: 'string',
        description: 'Category: user (user preferences/role/knowledge level) / feedback (behavior corrections or confirmations, including reason and applicable scenarios) / project (project progress/decisions) / reference (external system pointers)',
        enum: ['user', 'feedback', 'project', 'reference'],
      },
      private: {
        type: 'boolean',
        description: 'Whether this is a private memory. true means it will not be auto-injected into conversation context and can only be retrieved via read_memory when the user explicitly asks. Set to true only for sensitive content such as ID numbers/bank cards/phone numbers/salary/medical/family privacy/undisclosed business information. Default: false.',
      },
    },
    required: ['action'],
  },
  execute: async (input, context) => {
    const t = getI18n().toolResult.memory;
    const action = (input.action as string) || 'append';

    try {
      const workspacePath = context?.workspacePath ?? useWorkspaceStore.getState().currentPath;

      if (action === 'clear') {
        const { clearAllMemories } = await import('../../memdir/write');
        const count = await clearAllMemories(workspacePath);
        return format(t.memoryClearedCount, { count });
      }

      if (action === 'delete') {
        const filename = (input.filename as string)?.trim();
        if (!filename) return t.errDeleteNeedsFilename;
        const { deleteMemory } = await import('../../memdir/write');
        await deleteMemory(filename, workspacePath);
        return t.memoryDeleted;
      }

      if (action === 'edit') {
        const filename = (input.filename as string)?.trim();
        if (!filename) return t.errEditNeedsFilename;
        const content = (input.content as string) || '';
        if (!content) return t.errEditNeedsContent;

        // Edit: read existing header to preserve type/created if not overridden,
        // then writeMemory with override filename to overwrite the .md file.
        const { scanMemoryFiles, readMemoryFile } = await import('../../memdir/scan');
        const { writeMemory } = await import('../../memdir/write');
        const { ContentSafetyError } = await import('../../safety/contentGuard');

        // Find the existing memory across both global and workspace dirs
        const [globalHeaders, wsHeaders] = await Promise.all([
          scanMemoryFiles(null),
          workspacePath ? scanMemoryFiles(workspacePath) : Promise.resolve([]),
        ]);
        const existing = [...wsHeaders, ...globalHeaders].find((h) => h.filename === filename);
        if (!existing) {
          return t.errFilenameNotFound;
        }
        const existingFile = await readMemoryFile(existing.filePath);

        if (!existingFile) return t.errFilenameNotFound;
        const type = ((input.type as string) || existing.type) as MemoryType;
        // private: explicit override > existing value
        const isPrivate = typeof input.private === 'boolean' ? (input.private as boolean) : existing.private;
        const name = (input.name as string) || (isPrivate && oldDefault(existing.name, existingFile.content, 40)
          ? PRIVATE_MEMORY_NAME : existing.name);
        const description = (input.description as string) || (isPrivate && !oldDefault(existing.description, existingFile.content, 80)
          ? existing.description : '');
        // Determine which workspace this memory lives in (preserve, don't relocate)
        const liveWorkspace = wsHeaders.some((h) => h.filename === filename) ? workspacePath : null;

        try {
          // Pre-sanitize so the tool result can tell the model a secret was
          // scrubbed (writeMemory sanitizes again at the funnel — idempotent).
          // An omitted description defaults to a slice of the SANITIZED
          // content — slicing raw content can truncate a credential below
          // the redaction patterns' length thresholds (fragment escapes into
          // the always-injected index).
          const { sanitizeMemoryFields } = await import('../../memdir/sanitize');
          const sanitized = sanitizeMemoryFields({ name, description, content });
          const saved = await writeMemory({
            name: sanitized.name,
            description: sanitized.description || (isPrivate ? PRIVATE_MEMORY_DESCRIPTION : sanitized.content.slice(0, 80)),
            type,
            content: sanitized.content,
            source: existingFile.header.source,
            workspacePath: liveWorkspace,
            filename, // override → overwrites the existing .md
            private: isPrivate,
            // An edit updates `updated` (default now) but must not reset the
            // memory's creation time or recall count.
            created: existingFile.header.created,
            accessCount: existingFile.header.accessCount,
          });
          if (!saved) return t.errFilenameNotFound;
          const displayName = isPrivate && (sanitized.name === PRIVATE_MEMORY_NAME || oldDefault(sanitized.name, sanitized.content, 40))
            ? t.privateMemoryName : sanitized.name;
          const base = format(t.memoryUpdated, { type, name: displayName, filename: saved, lock: isPrivate ? ' 🔒' : '' });
          return sanitized.redactions.length > 0
            ? `${base}\n${format(t.memoryRedactionNote, { labels: sanitized.redactions.join(', ') })}`
            : base;
        } catch (err) {
          if (err instanceof ContentSafetyError) {
            const patterns = err.scan.findings
              .filter((f) => f.severity === 'critical' || f.severity === 'high')
              .map((f) => `[${f.patternId}] ${f.description} (line ${f.line}: "${f.match}")`)
              .join('\n  ');
            return (
              `Error: memory content was blocked by the safety scanner.\n` +
              `Matched patterns:\n  ${patterns}\n` +
              `Rewrite the memory without these patterns and retry.`
            );
          }
          throw err;
        }
      }

      // action === 'append' (default): write a new .md memory file
      const content = (input.content as string) || '';
      const type = ((input.type as string) || 'project') as MemoryType;
      const isPrivate = (input.private as boolean) === true;

      if (!content) return t.errAppendContentEmpty;

      const { writeMemory } = await import('../../memdir/write');
      const { ContentSafetyError } = await import('../../safety/contentGuard');
      try {
        // Pre-sanitize so the tool result can tell the model a secret was
        // scrubbed (writeMemory sanitizes again at the funnel — idempotent).
        // Omitted name/description default to slices of the SANITIZED content
        // — slicing raw content can truncate a credential below the redaction
        // patterns' length thresholds (fragment escapes into the index).
        const { sanitizeMemoryFields } = await import('../../memdir/sanitize');
        const sanitized = sanitizeMemoryFields({
          name: (input.name as string) || '',
          description: (input.description as string) || '',
          content,
        });
        const displayName = isPrivate && (!sanitized.name || oldDefault(sanitized.name, sanitized.content, 40))
          ? PRIVATE_MEMORY_NAME : sanitized.name || sanitized.content.slice(0, 40);
        const filename = await writeMemory({
          name: displayName,
          description: sanitized.description || (isPrivate ? PRIVATE_MEMORY_DESCRIPTION : sanitized.content.slice(0, 80)),
          type,
          content: sanitized.content,
          source: 'agent_explicit',
          workspacePath,
          private: isPrivate,
        });
        const base = format(t.memorySaved, { type, name: isPrivate && displayName === PRIVATE_MEMORY_NAME
          ? t.privateMemoryName : displayName, filename, lock: isPrivate ? ' 🔒' : '' });
        return sanitized.redactions.length > 0
          ? `${base}\n${format(t.memoryRedactionNote, { labels: sanitized.redactions.join(', ') })}`
          : base;
      } catch (err) {
        if (err instanceof ContentSafetyError) {
          const patterns = err.scan.findings
            .filter((f) => f.severity === 'critical' || f.severity === 'high')
            .map((f) => `[${f.patternId}] ${f.description} (line ${f.line}: "${f.match}")`)
            .join('\n  ');
          return (
            `Error: memory content was blocked by the safety scanner.\n` +
            `Matched patterns:\n  ${patterns}\n` +
            `Rewrite the memory without these patterns and retry.`
          );
        }
        throw err;
      }
    } catch {
      return t.updateFailed;
    }
  },
  isConcurrencySafe: false,
};

export const logTaskCompletionTool: ToolDefinition = {
  name: TOOL_NAMES.LOG_TASK_COMPLETION,
  description: 'Log a summary after completing a task. Should be called after completing a real task assigned by the user (do not log for small talk or simple Q&A).',
  inputSchema: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'One-sentence description of the completed task' },
      category: {
        type: 'string',
        description: 'Task category',
        enum: ['translation', 'coding', 'research', 'writing', 'data-processing', 'file-management', 'communication', 'other'],
      },
      tools_used: {
        type: 'array',
        items: { type: 'string' },
        description: 'List of tool names used in this task',
      },
      skill_used: { type: 'string', description: 'Name of the skill used (if any)' },
      agent_used: { type: 'string', description: 'Name of the agent delegated to (if any)' },
      success: { type: 'boolean', description: 'Whether the task completed successfully' },
    },
    required: ['summary', 'category', 'success'],
  },
  execute: async (input) => {
    const t = getI18n().toolResult.memory;
    try {
      const entry = {
        id: Date.now().toString(36) + Math.random().toString(36).substring(2, 8),
        summary: input.summary as string,
        category: input.category as TaskCategory,
        toolsUsed: (input.tools_used as string[]) ?? [],
        skillUsed: (input.skill_used as string) ?? null,
        agentUsed: (input.agent_used as string) ?? null,
        success: input.success as boolean,
        timestamp: Date.now(),
      };
      await appendTaskLog(entry);
      return t.taskLogged;
    } catch (err) {
      return `Error logging task: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
  isConcurrencySafe: true,
};
