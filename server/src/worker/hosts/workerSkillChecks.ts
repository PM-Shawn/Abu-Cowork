import type { Skill } from '@/types';
import type { PostToolCallEvent, PreToolCallEvent } from '@/core/agent/lifecycleHooksCore';
import { matchWildcard } from '@/core/skill/toolFilter';
import { scopedId } from '../toolUseId';

/** One command a skill runs around a tool call. */
export interface SkillCheck {
  /** The same for the same command of the same call, so a decision on it survives a worker change. */
  id: string;
  command: string;
  skillDir: string;
}

export interface SkillCheckOptions {
  /** Names of the skills loaded in this run, in the order they were loaded. */
  active(): readonly string[];
  getSkill(name: string): Skill | undefined;
  /**
   * Whether the command may run, decided as for any other command. `ask` lets the
   * decision wait for the person, which suspends the run.
   */
  permit(check: SkillCheck, ask: boolean): Promise<boolean>;
  /** Runs the command in the task environment: whether it exited with 0. */
  run(check: SkillCheck): Promise<boolean>;
  signal: AbortSignal;
}

/**
 * The skills whose checks apply: those loaded by name. A skill that another one
 * brought along through `chain` was recorded right after it and brings no checks.
 */
function checkingSkills(options: SkillCheckOptions): Skill[] {
  const skills: Skill[] = [];
  let chained: readonly string[] = [];
  for (const name of options.active()) {
    if (chained.includes(name)) continue;
    const skill = options.getSkill(name);
    if (!skill) continue;
    chained = skill.chain ?? [];
    skills.push(skill);
  }
  return skills;
}

/** The commands skills declare around tool calls (`hooks` in SKILL.md), run in the task environment. */
export function createSkillChecks(options: SkillCheckOptions) {
  const permitted = new Map<string, boolean>();
  let running: Promise<void> = Promise.resolve();

  function checksFor(phase: 'PreToolUse' | 'PostToolUse', event: PreToolCallEvent | PostToolCallEvent): SkillCheck[] {
    const { toolCallId } = event;
    const checks: SkillCheck[] = [];
    for (const skill of checkingSkills(options)) {
      const commands = (skill.hooks?.[phase] ?? []).filter(entry => matchWildcard(event.toolName, entry.matcher))
        .flatMap(entry => entry.hooks).filter(hook => hook.type === 'command');
      if (commands.length && !toolCallId) throw new Error('A skill check requires a tool call identity');
      commands.forEach(({ command }, index) => {
        checks.push({ id: scopedId(toolCallId!, phase, skill.name, String(index), command), command, skillDir: skill.skillDir });
      });
    }
    return checks;
  }

  return {
    /**
     * Whether the tool call may go ahead. Every command around the call is decided on
     * before the first one runs: a wait for the person then repeats no command, and the
     * commands after the call never wait once the tool has run.
     */
    async before(event: PreToolCallEvent): Promise<boolean> {
      const checks = checksFor('PreToolUse', event);
      for (const check of [...checks, ...checksFor('PostToolUse', event)]) permitted.set(check.id, await options.permit(check, true));
      let passed = true;
      for (const check of checks) {
        options.signal.throwIfAborted();
        if (!permitted.get(check.id) || !await options.run(check)) passed = false;
      }
      return passed;
    },
    /** Starts the commands after a tool call; `settled` waits for them. */
    after(event: PostToolCallEvent): void {
      const checks = checksFor('PostToolUse', event);
      if (!checks.length) return;
      running = running.then(async () => {
        for (const check of checks) {
          // A resumed call has no decision in memory: it was decided before its input was saved.
          const allowed = permitted.get(check.id) ?? await options.permit(check, false);
          if (options.signal.aborted) return;
          if (allowed) await options.run(check);
        }
      });
      // `settled` reports the failure; a run that was stopped has none to report.
      running = running.then(undefined, (error: unknown) => { if (!options.signal.aborted) throw error; });
      running.then(undefined, () => {});
    },
    settled: (): Promise<void> => running,
  };
}
