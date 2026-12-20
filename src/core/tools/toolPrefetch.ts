/**
 * Conditional tool loading — reduces tool token overhead by only injecting
 * tools when they're likely needed based on user input keywords.
 *
 * Core tools (~16) are always loaded. Conditional tools (~14) are loaded
 * only when keyword matching or settings indicate they're needed.
 */

import { TOOL_NAMES } from './toolNames';
import { isWindows } from '../../utils/platform';

/**
 * Hand-copied mirror of the tools `abu-browser-bridge/src/tools.ts` registers.
 * A tool missing here is never injected into a turn, so it is invisible to the
 * model no matter how correctly the rest of the stack routes it — pinned
 * against the real registration in `toolPrefetch.test.ts`.
 *
 * Exported so `browserToolPolicy.test.ts` can classify against the REAL tool
 * list instead of a hand-copied duplicate that could silently drift (a 24th
 * tool added here without a matching classification entry there would
 * otherwise stay green).
 */
export const BROWSER_TOOL_SUFFIXES = [
  'get_tabs',
  'snapshot',
  'find',
  'batch',
  'click',
  'upload_file',
  'download',
  'fill',
  'select',
  'wait_for',
  'get_dialog',
  'handle_dialog',
  'extract_text',
  'extract_table',
  'query_js',
  'scroll',
  'navigate',
  'keyboard',
  'execute_js',
  'screenshot',
  'screenshot_full_page',
  'connection_status',
  'get_downloads',
  'start_recording',
  'stop_recording',
] as const;

export const BUILTIN_BROWSER_TOOL_SUFFIXES = [...BROWSER_TOOL_SUFFIXES, 'list_tabs', 'create_tab', 'close_tab', 'retain_tab'] as const;

const BUILTIN_BROWSER_TOOLS = BUILTIN_BROWSER_TOOL_SUFFIXES.map(
  (name) => `abu-browser__${name}`,
);
const CHROME_BRIDGE_TOOLS = [...BROWSER_TOOL_SUFFIXES, 'create_tab', 'close_tab'].map(
  (name) => `abu-browser-bridge__${name}`,
);

/** Tools always present in every turn (~3000 tokens) */
export const CORE_TOOL_NAMES: ReadonlySet<string> = new Set([
  TOOL_NAMES.READ_FILE,
  TOOL_NAMES.WRITE_FILE,
  TOOL_NAMES.EDIT_FILE,
  // Core like edit_file; selectToolsForProfile keeps one editing style per model.
  TOOL_NAMES.APPLY_PATCH,
  TOOL_NAMES.LIST_DIRECTORY,
  TOOL_NAMES.SEARCH_FILES,
  TOOL_NAMES.FIND_FILES,
  TOOL_NAMES.RUN_COMMAND,
  TOOL_NAMES.WEB_SEARCH,
  TOOL_NAMES.HTTP_FETCH,
  TOOL_NAMES.REQUEST_WORKSPACE,
  // ask_user_question 常驻 core —— 对齐 Claude（其 bundle 里 AskUserQuestion 与
  // ToolSearch 并列常驻、不走延迟加载）。否则弱模型走不通 tool_search→调用 的链路，
  // 会误判“工具不可用”并退化成纯文本提问。
  TOOL_NAMES.ASK_USER_QUESTION,
  TOOL_NAMES.USE_SKILL,
  TOOL_NAMES.DELEGATE_TO_AGENT,
  TOOL_NAMES.TOOL_SEARCH,
  // show_widget / read_me are core for the same reason as ask_user_question:
  // visualization is now a primary capability (replacing the old ```html
  // fence output). If they went through deferred tool_search discovery,
  // weaker models would misjudge them as unavailable and regress to plain
  // text / fence output.
  TOOL_NAMES.SHOW_WIDGET,
  TOOL_NAMES.READ_ME,
  // report_plan is both how a plan is declared and the only way its steps are
  // marked in_progress / completed, and the current plan is injected into
  // every turn. Offered only in early turns, a long task reaches a point where
  // the model keeps being told "step N is in progress" with no tool to move it
  // on, and works on step N again.
  TOOL_NAMES.REPORT_PLAN,
  // present_files is the only way a turn's files become cards under the reply,
  // and it is called at the end of a turn, long after any keyword of the
  // user's message could have loaded it.
  TOOL_NAMES.PRESENT_FILES,
  // read_skill_file is how an active skill's bundled files are read; adding it
  // only once a skill is active changed the tool roster mid-run (use_skill),
  // re-billing the cached prefix.
  TOOL_NAMES.READ_SKILL_FILE,
]);

/** Keyword → tool mapping for demand-based loading */
const PREFETCH_RULES: ReadonlyArray<{
  keywords: readonly string[];
  tools: readonly string[];
}> = [
  {
    keywords: ['定时', '计划', '每天', '每周', '自动执行', 'schedule', 'cron'],
    tools: [TOOL_NAMES.MANAGE_SCHEDULED_TASK],
  },
  {
    // Goal mode: "keep going until it is done" requests.
    keywords: ['设个目标', '设定目标', '目标模式', '做完', '全部完成', '直到', '为止', '不要停', '/goal', 'until done', 'until it', 'keep going', 'finish all'],
    tools: [TOOL_NAMES.MANAGE_GOAL],
  },
  {
    keywords: ['触发', '监听', '事件', '自动响应', 'trigger', 'webhook'],
    tools: [TOOL_NAMES.MANAGE_TRIGGER],
  },
  {
    keywords: ['文件变化', '文件监听', '新文件', 'watch'],
    tools: [TOOL_NAMES.MANAGE_FILE_WATCH],
  },
  {
    keywords: ['图片', '图像', '照片', '画', '生成图', '宽高比', 'image', 'dall', 'aspect ratio'],
    tools: [TOOL_NAMES.GENERATE_IMAGE, TOOL_NAMES.EDIT_IMAGE, TOOL_NAMES.PROCESS_IMAGE],
  },
  {
    keywords: ['缩放', '裁剪', '压缩图', '转换格式', 'resize', 'crop'],
    tools: [TOOL_NAMES.PROCESS_IMAGE],
  },
  {
    // send_file is deferred by default; promote it on send-intent so an IM run
    // doesn't need a tool_search round-trip first. Harmless in non-IM runs —
    // effectiveBlockedTools removes send_file there regardless of prefetch.
    keywords: ['发给我', '发我', '发送给', '发文件', '发图', '发张图', '传给我', '发过来', '发给你', 'send file', 'send me'],
    tools: [TOOL_NAMES.SEND_FILE],
  },
  {
    keywords: ['剪贴板', '粘贴板', '复制的', '粘贴', 'clipboard'],
    tools: [TOOL_NAMES.CLIPBOARD_READ, TOOL_NAMES.CLIPBOARD_WRITE],
  },
  {
    // Naming a document file is the moment it matters whether the user has it
    // open: writing behind Office's back fails, or discards their unsaved
    // edits. Left deferred, the model had to spend a tool_search round-trip
    // discovering check_open_document first — measured in a real run. The
    // extensions are the precise signal; '.doc' covers '.docx' by substring,
    // as '.xls' and '.ppt' do for theirs. '.csv' earns its place because a csv
    // open in Excel is the case that produced the original EBUSY defect.
    keywords: ['.doc', '.xls', '.ppt', '.csv', 'excel', 'wps', '表格', '电子表格'],
    tools: [TOOL_NAMES.CHECK_OPEN_DOCUMENT],
  },
  {
    keywords: ['创建技能', '保存技能', '新技能', '修改技能', '创建代理', '新代理'],
    tools: [TOOL_NAMES.SKILL_MANAGE, TOOL_NAMES.SAVE_AGENT, TOOL_NAMES.TEST_SKILL_TRIGGER, TOOL_NAMES.IMPROVE_SKILL_DESCRIPTION],
  },
  {
    keywords: ['mcp', '工具服务', '缺少工具', '安装服务'],
    tools: [TOOL_NAMES.MANAGE_MCP_SERVER],
  },
  {
    keywords: [
      '内置浏览器',
      '阿布浏览器',
      '网页',
      '网址',
      '网站',
      '浏览器',
      '百度',
      'browser',
      'web page',
      'http://',
      'https://',
    ],
    tools: BUILTIN_BROWSER_TOOLS,
  },
  {
    keywords: ['之前', '上次', '最近', '记得', '回忆', '干了什么', '干了啥', '聊过', '做过', '历史', 'recall', '记忆'],
    tools: [TOOL_NAMES.RECALL],
  },
  {
    // Save-to-memory triggers — promote update_memory so the model sees its
    // detailed schema (where the memory-writing conventions now live after
    // v0.18.6 slashed the always-on memory-mgmt section).
    keywords: ['记住这个', '记住这一点', '帮我记下', '帮我记住', '记下来', '别忘了', '请记住', '保存到记忆', '存进记忆', 'remember this', 'save to memory'],
    tools: [TOOL_NAMES.UPDATE_MEMORY],
  },
  {
    keywords: ['通知我', '提醒我', '完成后通知', 'notify'],
    tools: [TOOL_NAMES.SYSTEM_NOTIFY],
  },
  {
    keywords: ['截屏', '截图', '屏幕', '打开应用', '点击', '操控电脑', '操作电脑', '鼠标', '键盘', 'screenshot', 'click', 'computer use', '帮我打开', '帮我点'],
    tools: [TOOL_NAMES.COMPUTER],
  },
  {
    keywords: ['并行', '同时', '分别', '各自', '批量', 'parallel', 'batch', 'fan out', 'fan-out'],
    tools: [TOOL_NAMES.RUN_AGENT_BATCH],
  },
];

export interface PrefetchContext {
  userInput: string;
  computerUseEnabled: boolean;
  /** Plain per-skill facts, so a sidecar-run loop can supply them without the skill index. */
  activeSkills: readonly { name: string; blockedTools?: string[] }[];
  turnCount: number;
  /** The conversation carries a goal (any phase) — keep manage_goal loaded. */
  hasGoal?: boolean;
  hasImageEdit?: boolean;
}

/**
 * Determine which conditional tools should be loaded for this turn.
 *
 * Returns tool names to add on top of CORE_TOOL_NAMES.
 * Skill allowed-tools whitelist takes priority — when a skill defines
 * allowed-tools, prefetch is skipped entirely (handled by resolveTools).
 */
export function prefetchTools(ctx: PrefetchContext): string[] {
  const additionalTools: string[] = [];
  const lower = ctx.userInput.toLowerCase();
  if (ctx.hasImageEdit) additionalTools.push(TOOL_NAMES.EDIT_IMAGE);

  // Keyword matching
  for (const rule of PREFETCH_RULES) {
    if (rule.keywords.some(k => lower.includes(k))) {
      additionalTools.push(...rule.tools);
    }
  }

  // Windows is the only platform with an attach surface behind it, and
  // promotion is session-sticky — prefetching it elsewhere would keep a tool
  // in the roster for the rest of the conversation to answer "not supported".
  if (!isWindows()) {
    const index = additionalTools.indexOf(TOOL_NAMES.CHECK_OPEN_DOCUMENT);
    if (index !== -1) additionalTools.splice(index, 1);
  }

  // Computer Use stays loaded while enabled. Keyword prefetch may expose the
  // tool while disabled so it can return the hard-gate setup guidance, but the
  // tool itself must never flip the setting.
  if (ctx.computerUseEnabled) {
    additionalTools.push(TOOL_NAMES.COMPUTER);
  }

  if (ctx.activeSkills.some((skill) => skill.name === 'Abu-Browser')) {
    additionalTools.push(...BUILTIN_BROWSER_TOOLS);
  }
  if (ctx.activeSkills.some((skill) => skill.name === 'Abu-Chrome-Bridge')) {
    additionalTools.push(TOOL_NAMES.MANAGE_MCP_SERVER, ...CHROME_BRIDGE_TOOLS);
  }
  // The app builder's first step is asking app_prepare what the user already has.
  if (ctx.activeSkills.some((skill) => skill.name === 'abu-app-builder')) {
    additionalTools.push(TOOL_NAMES.APP_PREPARE);
  }

  // Goal mode: once a conversation has a goal the model must always be able
  // to complete / block it, so the tool stays loaded (a stable roster also
  // keeps the prompt cache warm across rounds).
  if (ctx.hasGoal) {
    additionalTools.push(TOOL_NAMES.MANAGE_GOAL);
  }

  // First turn: load system info
  if (ctx.turnCount === 0) {
    additionalTools.push(TOOL_NAMES.GET_SYSTEM_INFO);
  }

  // Memory tools are loaded from the first step: `turnCount` counts agent-loop
  // steps, so gating on it changed the roster (tools array and deferred-tools
  // list) on every run's 3rd request and re-billed the cached prefix.
  additionalTools.push(TOOL_NAMES.LOG_TASK_COMPLETION);
  additionalTools.push(TOOL_NAMES.UPDATE_MEMORY);

  return [...new Set(additionalTools)];
}
