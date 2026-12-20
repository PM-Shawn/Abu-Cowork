import type { PromptSection } from '@/core/llm/promptSections';

export function memoryIndexSection(content: string, recall: boolean): PromptSection {
  return { name: 'memory-index', text: `\n## Your Long-term Memory Index
The following is your cross-session memory index. Entries marked [feedback] are behavioral guidance from the user and should be followed.${recall ? " If an index entry's description is not enough to make a judgment, call the recall tool to fetch the full content by keyword." : ''}
<memory-index>
${content.trim()}
</memory-index>`, cacheable: true };
}
