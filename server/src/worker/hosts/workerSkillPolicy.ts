import { isSkillNameAllowed } from '@/core/skill/skillNamePolicy';

/** `src/core/skill/organizationSkillPolicy.ts` for a cloud task: writers refuse the names the skill loader refuses. */
export function skillPolicyDenial(name: string): string | null {
  return isSkillNameAllowed(name) ? null : `skill '${name}' blocked by policy`;
}
