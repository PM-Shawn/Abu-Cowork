import type { SubagentDefinition } from '@/types';
import { TOOL_NAMES } from '../tools/toolNames';

export const PRESET_AGENTS: Record<string, { description: string; systemPrompt: string; tools: string[] }> = {
  research: {
    description: 'Information search and research',
    systemPrompt: 'You are a professional research assistant. Focus on searching, reading, and analyzing information, and output structured research results.',
    tools: [TOOL_NAMES.READ_FILE, TOOL_NAMES.LIST_DIRECTORY, TOOL_NAMES.FIND_FILES, TOOL_NAMES.SEARCH_FILES, TOOL_NAMES.WEB_SEARCH, TOOL_NAMES.HTTP_FETCH],
  },
  writer: {
    description: 'Content creation and document writing',
    systemPrompt: 'You are a professional writing assistant. Skilled at writing documents, reports, emails, and other text content.',
    tools: [TOOL_NAMES.READ_FILE, TOOL_NAMES.WRITE_FILE, TOOL_NAMES.EDIT_FILE, TOOL_NAMES.LIST_DIRECTORY, TOOL_NAMES.FIND_FILES, TOOL_NAMES.SEARCH_FILES, TOOL_NAMES.WEB_SEARCH],
  },
  executor: {
    description: 'Executing complex operational tasks',
    systemPrompt: 'You are an efficient execution assistant. Able to use various tools to complete file operations, command execution, and other tasks.',
    tools: [],
  },
};

export function buildPresetAgent(type: string): SubagentDefinition {
  const preset = PRESET_AGENTS[type];
  return { name: `preset-${type}`, description: preset.description, systemPrompt: preset.systemPrompt,
    filePath: '__preset__', tools: preset.tools.length ? preset.tools : undefined, maxTurns: type === 'research' ? 15 : 20 };
}
