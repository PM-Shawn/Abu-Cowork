/**
 * Where the skill loader of a worker finds the plugin skills of the computer its run belongs to.
 * They are mounted in the task environment with the other skills; `orchestration.ts` shows them
 * in this folder, which is not on the disk. Takes the place of `src/core/plugin/skillRoots.ts`
 * in the worker.
 */

import path from 'node:path';
import type { PluginSkillLocation } from '@/core/plugin/skillRoots';

export function pluginSkillsRoot(homeDir: string): string {
  return path.join(homeDir, '.abu', 'plugin-skills');
}

export async function pluginSkillLocations(home: string): Promise<PluginSkillLocation[]> {
  return [{ path: pluginSkillsRoot(home), direct: false }];
}
