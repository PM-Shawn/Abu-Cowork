/**
 * Rendering and resolution of a conversation's active skills.
 *
 * Hosts provide their resource index when preparing a run. The desktop skill
 * loader is the default. The agent loop receives rendered instructions and
 * the per-skill facts needed for tool exposure (`ActiveSkillInfo`).
 */
import type { PromptSection } from '../llm/promptSections';
import type { Skill } from '../../types';
import { joinPath } from '../../utils/pathUtils';
import { skillLoader } from './loader';
import { substituteVariables } from './preprocessor';

export type ActiveSkillSource = Pick<typeof skillLoader, 'getSkill' | 'listSupportingFiles'> & { fileReferenceRoot?: string };

/** Absolute resource locations accompany instructions in hosts using file tools. */
export function skillFileInstructions(skill: Pick<Skill, 'skillDir' | 'filePath'>, content: string): string {
  return `Skill directory: ${JSON.stringify(skill.skillDir)}\nSkill manifest: ${JSON.stringify(skill.filePath)}\nRead supporting files with read_file using absolute paths inside this directory.\n\n${content}`;
}

/** What the agent loop needs to know about an active skill. Plain data, safe to send to the sidecar. */
export interface ActiveSkillInfo {
  name: string;
  blockedTools?: string[];
}

/**
 * Resolve active skill names against the skill index. A name the index does
 * not return (removed, disabled by the organization's policy) is dropped, so
 * it stops influencing the run.
 */
export function resolveActiveSkillInfo(names: readonly string[] | undefined, source: ActiveSkillSource = skillLoader): ActiveSkillInfo[] {
  const resolved: ActiveSkillInfo[] = [];
  for (const name of names ?? []) {
    const skill = source.getSkill(name);
    if (!skill) continue;
    resolved.push(skill.blockedTools?.length
      ? { name: skill.name, blockedTools: [...skill.blockedTools] }
      : { name: skill.name });
  }
  return resolved;
}

/** One skill's instructions: its body with variables substituted, then its reference files. */
export async function renderSkillInstructions(
  skill: Skill,
  args: string,
  conversationId: string,
  source: ActiveSkillSource = skillLoader,
): Promise<string> {
  const processed = substituteVariables(skill.content, args, skill.skillDir, conversationId);
  let block = `### ${skill.name}\n${source.fileReferenceRoot ? skillFileInstructions(skill, processed) : processed}`;

  // SK-5: List supporting files for progressive disclosure
  const supportingFiles = await source.listSupportingFiles(skill.name);
  if (supportingFiles.length > 0) {
    block += `\n\n**Available reference files** (use \`${source.fileReferenceRoot ? 'read_file' : 'read_skill_file'}\` tool to load when needed):\n`;
    block += supportingFiles.map(f => {
      if (source.fileReferenceRoot) return `- ${joinPath(skill.skillDir, f)}`;
      if (f.startsWith('scripts/') || f.startsWith('scripts\\')) {
        const absPath = joinPath(skill.skillDir, f);
        return `- ${f} (path: ${absPath})`;
      }
      return `- ${f}`;
    }).join('\n');
  }

  return block;
}

/**
 * System-prompt section for the skills that are already active when a run
 * starts (a project's default skills). Skills the model activates during the
 * run arrive in the `use_skill` tool result instead.
 */
export async function buildActiveSkillsSection(
  names: readonly string[] | undefined,
  argsByName: Readonly<Record<string, string>> | undefined,
  conversationId: string,
  source: ActiveSkillSource = skillLoader,
): Promise<PromptSection | undefined> {
  const blocks: string[] = [];
  for (const name of names ?? []) {
    const skill = source.getSkill(name);
    if (!skill) continue;
    blocks.push(await renderSkillInstructions(skill, argsByName?.[name] ?? '', conversationId, source));
  }
  if (blocks.length === 0) return undefined;
  return {
    name: 'active-skills',
    text: `## Active Skill Instructions\n${blocks.join('\n\n')}`,
    cacheable: true,
  };
}
