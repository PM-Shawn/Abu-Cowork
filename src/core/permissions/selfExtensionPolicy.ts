/**
 * Self-extension consequence classification.
 *
 * Abu lets the agent grow its own capabilities and automations — create
 * subagents, install MCP servers, rewrite its persona, and schedule future
 * unattended work. These operations write durable state that shapes later
 * turns or runs, and the model can be
 * steered by whatever it just read (a web page, a document, a tool result).
 * Without a gate, one injected instruction buys a persistent foothold: an MCP
 * server that spawns processes, a subagent with an attacker-authored system
 * prompt, or a rewritten persona that survives into every future conversation.
 *
 * Skills already got this treatment (draft queue + content guard + audited
 * history). Durable automation writes need the same consequence gate.
 *
 * Unlike browser automation there is no per-conversation grant: these are rare,
 * deliberate acts, so each one is worth its own confirmation.
 */

import { TOOL_NAMES } from '../tools/toolNames';
import { getI18n } from '../../i18n';

/** manage_mcp_server actions that add a server (and therefore spawn processes or reach a URL). */
const MCP_INSTALLING_ACTIONS = new Set(['install', 'add_custom', 'ensure']);
const AUTOMATION_MANAGER_TOOLS = new Set<string>([
  TOOL_NAMES.MANAGE_TRIGGER,
  TOOL_NAMES.MANAGE_SCHEDULED_TASK,
  TOOL_NAMES.MANAGE_FILE_WATCH,
]);

export interface SelfExtensionAction {
  /** Short, human-readable description of what is about to be written. */
  summary: string;
}

/** What the caller read from disk about the call, for summaries that depend on it. */
export interface SelfExtensionFacts {
  /**
   * save_agent: an AGENT.md already exists where this call would write
   * (`saveAgentWouldReplace`). Anything but an explicit `false` reads as a
   * replace — never the model's `overwrite` flag.
   */
  saveAgentReplaces?: boolean;
  /**
   * save_team: a team of this name already exists (`saveTeamWouldReplace`).
   * Anything but an explicit `false` reads as a replace.
   */
  saveTeamReplaces?: boolean;
}

/**
 * A `skill_manage` call in a cloud task that writes to the person's own skills,
 * which every task uses: an install, and any change while the conversation has
 * no project. A project's own skills need no confirmation.
 */
export function skillWriteAffectsAllTasks(input: Record<string, unknown>, hasProject: boolean): SelfExtensionAction | null {
  const action = typeof input.action === 'string' ? input.action : '';
  if (hasProject && action !== 'install') return null;
  const target = [action === 'install' ? input.source : input.name].find((value) => typeof value === 'string' && value);
  return { summary: target ? `skill_manage (${action}): ${target}` : `skill_manage (${action})` };
}

/**
 * Classify a tool call that would extend the agent's own capabilities.
 * Returns null when the call does not write durable capability state.
 */
export function classifySelfExtension(
  name: string,
  input: Record<string, unknown>,
  facts: SelfExtensionFacts = {},
): SelfExtensionAction | null {
  if (name === TOOL_NAMES.SAVE_AGENT) {
    // The user approving this is the one check on the model's claim that they
    // asked to change an existing expert, so the summary says which it is.
    const t = getI18n().commandConfirm;
    const mode = facts.saveAgentReplaces === false ? t.selfExtensionSaveAgentNew : t.selfExtensionSaveAgentReplace;
    const agentName = typeof input.name === 'string' ? input.name : '';
    return { summary: agentName ? `save_agent (${mode}): ${agentName}` : `save_agent (${mode})` };
  }

  if (name === TOOL_NAMES.SAVE_TEAM) {
    // Same durable foothold as an expert: the team is overwritten by name, and
    // `leaderNote` is free text handed to the leader on every later run of it.
    const t = getI18n().commandConfirm;
    const mode = facts.saveTeamReplaces === false ? t.selfExtensionSaveTeamNew : t.selfExtensionSaveTeamReplace;
    const teamName = typeof input.name === 'string' ? input.name.trim() : '';
    return { summary: teamName ? `save_team (${mode}): ${teamName}` : `save_team (${mode})` };
  }

  if (name === TOOL_NAMES.UPDATE_SOUL) {
    return { summary: 'update_soul' };
  }

  if (name === TOOL_NAMES.MANAGE_MCP_SERVER) {
    const action = typeof input.action === 'string' ? input.action : '';
    if (!MCP_INSTALLING_ACTIONS.has(action)) return null;
    const target = typeof input.name === 'string' && input.name
      ? input.name
      : typeof input.query === 'string' ? input.query : '';
    return { summary: target ? `manage_mcp_server (${action}): ${target}` : `manage_mcp_server (${action})` };
  }

  if (AUTOMATION_MANAGER_TOOLS.has(name)) {
    const action = typeof input.action === 'string' ? input.action : '';
    // Listing is observational. Everything else fails closed so a newly added
    // mutation cannot silently escape the durable-state gate.
    if (action === 'list') return null;
    return { summary: action ? `${name} (${action})` : name };
  }

  return null;
}
