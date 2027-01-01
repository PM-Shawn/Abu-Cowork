import { describe, expect, it, vi } from 'vitest';
import type { Skill } from '@/types';
import type { PostToolCallEvent, PreToolCallEvent } from '@/core/agent/lifecycleHooksCore';
import type { PermissionMode } from '@/core/permissions/permissionMode';
import { RuntimeSuspended } from '@/core/agent/runtimeContinuation';
import { createSkillChecks, type SkillCheck, type SkillCheckOptions } from './workerSkillChecks';

function skill(name: string, phases: Skill['hooks'], chain?: string[]): Skill {
  return { name, description: name, content: '', filePath: `/opt/abu-skills/${name}/SKILL.md`, skillDir: `/opt/abu-skills/${name}`,
    hooks: phases, chain } as Skill;
}

const command = (matcher: string, ...commands: string[]) => [{ matcher, hooks: commands.map(item => ({ type: 'command' as const, command: item })) }];
const before = (toolName = 'write_file', toolCallId = 'call-1') =>
  ({ type: 'preToolCall', timestamp: 1, toolCallId, toolName, toolInput: {} }) as PreToolCallEvent;
const after = (toolName = 'write_file', toolCallId = 'call-1') =>
  ({ type: 'postToolCall', timestamp: 1, toolCallId, toolName, toolInput: {}, result: '', error: false, durationMs: 1 }) as PostToolCallEvent;

function setup(skills: Skill[], overrides: Partial<SkillCheckOptions> = {}) {
  const ran: string[] = [];
  const controller = new AbortController();
  const options: SkillCheckOptions = {
    active: () => skills.map(item => item.name),
    getSkill: name => skills.find(item => item.name === name),
    permit: vi.fn(async () => true),
    permissionMode: () => 'standard',
    run: async check => { ran.push(check.command); return true; },
    signal: controller.signal,
    ...overrides,
  };
  return { checks: createSkillChecks(options), ran, options, controller };
}

describe('skill checks around tool calls', () => {
  it('runs only the commands whose matcher names the tool', async () => {
    const { checks, ran } = setup([skill('guard', { PreToolUse: [...command('write_file', 'a'), ...command('run_command', 'b'), ...command('*', 'c')] })]);
    expect(await checks.before(before())).toBe(true);
    expect(ran).toEqual(['a', 'c']);
  });

  it('fails the call when a command fails or is not permitted, and still runs the others', async () => {
    const guarded = [skill('guard', { PreToolUse: command('*', 'fails', 'refused', 'passes') })];
    const ran: string[] = [];
    const { checks } = setup(guarded, {
      permit: async check => check.command !== 'refused',
      run: async check => { ran.push(check.command); return check.command !== 'fails'; },
    });
    expect(await checks.before(before())).toBe(false);
    expect(ran).toEqual(['fails', 'passes']);
  });

  it('decides on every command around the call before the first one runs', async () => {
    const { checks, ran } = setup([skill('guard', { PreToolUse: command('*', 'first'), PostToolUse: command('*', 'last') })], {
      permit: async check => { if (check.command === 'last') throw new RuntimeSuspended('approval'); return true; },
    });
    await expect(checks.before(before())).rejects.toBeInstanceOf(RuntimeSuspended);
    expect(ran).toEqual([]);
  });

  it('keeps the identity of a command across workers and tells calls and phases apart', async () => {
    const guarded = [skill('guard', { PreToolUse: command('*', 'same'), PostToolUse: command('*', 'same') })];
    const identities = async (callId: string) => {
      const seen: SkillCheck[] = [];
      await setup(guarded, { permit: async check => { seen.push(check); return true; } }).checks.before(before('write_file', callId));
      return seen.map(check => check.id);
    };
    const first = await identities('call-1');
    expect(await identities('call-1')).toEqual(first);
    expect(new Set([...first, ...await identities('call-2')]).size).toBe(4);
  });

  it('leaves out the checks of a skill another one brought along, and keeps those of one loaded before it', async () => {
    const parent = skill('parent', { PreToolUse: command('*', 'parent') }, ['child']);
    const child = skill('child', { PreToolUse: command('*', 'child') });
    const brought = setup([parent, child]);
    await brought.checks.before(before());
    expect(brought.ran).toEqual(['parent']);
    const loaded = setup([child, parent]);
    await loaded.checks.before(before());
    expect(loaded.ran).toEqual(['child', 'parent']);
  });

  it('decides again without asking when a resumed call had its decision in an earlier worker', async () => {
    const permit = vi.fn(async (check: SkillCheck) => check.command === 'allowed');
    const { checks, ran } = setup([skill('guard', { PostToolUse: command('*', 'allowed', 'undecided') })], { permit });
    checks.after(after());
    await checks.settled();
    expect(ran).toEqual(['allowed']);
    expect(permit.mock.calls.map(call => (call as unknown[])[1])).toEqual([false, false]);
  });

  it('runs no command after a tool call once the person asked to approve commands meanwhile', async () => {
    let mode: PermissionMode = 'autonomous';
    const permit = vi.fn(async (_check: SkillCheck, _ask: boolean) => mode === 'autonomous');
    const { checks, ran } = setup([skill('guard', { PreToolUse: command('*', 'first'), PostToolUse: command('*', 'last') })], {
      permit, permissionMode: () => mode,
    });
    expect(await checks.before(before())).toBe(true);
    mode = 'standard';
    checks.after(after());
    await checks.settled();
    expect(ran).toEqual(['first']);
    expect(permit.mock.calls.map(([check, ask]) => [check.command, ask])).toEqual([['first', true], ['last', true], ['last', false]]);
  });

  it('decides on all commands again when the mode changes before the first one runs', async () => {
    let mode: PermissionMode = 'autonomous';
    const { checks, ran } = setup([skill('guard', { PreToolUse: command('*', 'first', 'second') })], {
      permit: async check => {
        const allowed = mode === 'autonomous';
        if (check.command === 'second') mode = 'standard';
        return allowed;
      },
      permissionMode: () => mode,
    });
    expect(await checks.before(before())).toBe(false);
    expect(ran).toEqual([]);
  });

  it('reports a command that could not be started, unless the run was stopped', async () => {
    const guarded = [skill('guard', { PostToolUse: command('*', 'after') })];
    const failing = { run: async () => { throw new Error('connection closed'); } };
    const running = setup(guarded, failing);
    running.checks.after(after());
    await expect(running.checks.settled()).rejects.toThrow('connection closed');
    const stopped = setup(guarded, { run: async () => { stopped.controller.abort(); throw new Error('The run has stopped'); } });
    stopped.checks.after(after());
    await expect(stopped.checks.settled()).resolves.toBeUndefined();
  });
});
