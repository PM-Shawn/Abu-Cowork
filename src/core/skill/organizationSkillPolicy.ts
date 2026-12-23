import { getCurrentPolicy } from '@/core/enterprise/policy/enforcer';
import { checkSkill } from '@/core/enterprise/policy/matcher';

/**
 * The policy's reason when a skill may not answer to `name`, otherwise `null`. The build of the
 * cloud worker uses `server/src/worker/hosts/workerSkillPolicy.ts` in place of this module.
 */
export function skillPolicyDenial(name: string): string | null {
  const result = checkSkill(getCurrentPolicy(), name);
  return result.decision === 'deny' ? (result.reason ?? `skill '${name}' blocked by policy`) : null;
}
