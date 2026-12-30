import type { Conversation, Skill, ToolDefinition, ToolExecutionContext } from '@/types';
import type { SkillLoader } from '../../skill/loader';
import { renderSkillInstructions } from '../../skill/activeSkillInstructions';
import { createSkillViewTool } from './skillViewTools';
import { TOOL_NAMES } from '../toolNames';
import { getI18n, format } from '@/i18n';

export type SkillSourcePort = Pick<SkillLoader, 'getSkill' | 'getAvailableSkills' | 'isBlockedByPolicy' |
  'listSupportingFiles' | 'loadSupportingFile'> & { fileReferenceRoot?: string };

export function recordSkill(conversation: Conversation, name: string, args?: string) {
  conversation.activeSkills ??= [];
  if (!conversation.activeSkills.includes(name)) conversation.activeSkills.push(name);
  if (args) conversation.activeSkillArgs = { ...conversation.activeSkillArgs, [name]: args };
}

export interface SkillHost {
  source: SkillSourcePort;
  conversationId?: string;
  disabledSkills?: readonly string[];
  enable?(name: string): void;
  activate(name: string, args?: string): void;
  hooks?(skill: Skill): Promise<void>;
}

export function createSkillTools(host: (context?: ToolExecutionContext) => SkillHost) {
  const useSkillTool: ToolDefinition = {
    name: TOOL_NAMES.USE_SKILL,
    description: 'Load a skill to assist with the current task. Returns the skill\'s instructions; follow them for the rest of this task. Use when the user request matches a skill\'s TRIGGER condition.',
    inputSchema: {
      type: 'object',
      properties: {
        skill_name: { type: 'string', description: 'The name of the skill to use (e.g., "explain-code", "write-tests")' },
        context: { type: 'string', description: 'Additional context or arguments to pass to the skill' },
      },
      required: ['skill_name'],
    },
    execute: async (input, context) => {
      const run = host(context);
      const { source } = run;
      const skillName = (input.skill_name as string).replace(/^\/+/, '');
      const args = input.context as string | undefined;
      const skill = source.getSkill(skillName);
      const t = getI18n().toolResult.agent;
      if (!skill) {
        if (source.isBlockedByPolicy(skillName)) return format(t.skillBlockedByPolicy, { skillName });
        return format(t.skillMissing, { name: skillName, list: source.getAvailableSkills().map(s => s.name).join(', ') });
      }
      if (run.disabledSkills?.includes(skillName)) run.enable?.(skillName);
      run.activate(skillName, args);
      if (skill.hooks) await run.hooks?.(skill);
      const chained: Skill[] = [];
      for (const name of skill.chain ?? []) {
        const next = source.getSkill(name);
        if (next) {
          chained.push(next);
          run.activate(name);
        }
      }
      let result = format(t.skillLoaded, { name: skill.name, description: skill.description });
      if (args) result += format(t.skillContextLine, { context: args });
      result += t.skillInstructionsFollow;
      const id = run.conversationId ?? '';
      const instructions = [await renderSkillInstructions(skill, args ?? '', id, source)];
      for (const next of chained) instructions.push(await renderSkillInstructions(next, '', id, source));
      return `${result}\n\n${instructions.join('\n\n')}`;
    },
    isConcurrencySafe: false,
  };
  const readSkillFileTool: ToolDefinition = {
    name: TOOL_NAMES.READ_SKILL_FILE,
    description: 'Read supporting files (reference documents, templates, examples, etc.) from an activated skill\'s directory. Use when the skill\'s SKILL.md references supporting files.',
    inputSchema: {
      type: 'object',
      properties: {
        skill_name: { type: 'string', description: 'Name of the skill' },
        path: { type: 'string', description: 'Relative path within the skill directory, e.g. "reference.md" or "examples/api.md"' },
      },
      required: ['skill_name', 'path'],
    },
    execute: async (input, context) => {
      const skillName = input.skill_name as string;
      const relativePath = input.path as string;
      const t = getI18n().toolResult.agent;
      if (relativePath.includes('..') || /^([/\\]|[A-Za-z]:)/.test(relativePath)) return t.skillInvalidPath;
      const { source } = host(context);
      const content = await source.loadSupportingFile(skillName, relativePath);
      if (content !== null) return content;
      const files = await source.listSupportingFiles(skillName);
      if (files.length > 0) {
        return format(t.skillFileMissing, { name: skillName, path: relativePath, list: files.map(f => `- ${f}`).join('\n') });
      }
      return format(t.skillFileUnknown, { name: skillName, path: relativePath });
    },
    isConcurrencySafe: false,
  };
  return { useSkillTool, readSkillFileTool, skillViewTool: createSkillViewTool(() => host().source) };
}
