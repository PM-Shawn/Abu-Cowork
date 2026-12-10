import { describe, expect, it } from 'vitest';
import { checkRuntimeToolCallPatterns, type RuntimeToolCallPatterns } from './runtimeToolPatterns';

describe('runtime concrete tool pattern check', () => {
  it('preserves command and file input constraints', () => {
    const patterns = { allowedTools: ['run_command(npm run *)', 'write_file(/workspace/reports/**)'] };
    expect(checkRuntimeToolCallPatterns(patterns, 'run_command', { command: 'npm run lint' })).toEqual({ allowed: true });
    expect(checkRuntimeToolCallPatterns(patterns, 'run_command', { command: 'curl https://example.test' }).allowed).toBe(false);
    expect(checkRuntimeToolCallPatterns(patterns, 'write_file', { path: '/workspace/reports/result.txt' }).allowed).toBe(true);
    expect(checkRuntimeToolCallPatterns(patterns, 'write_file', { path: '/workspace/source/result.txt' }).allowed).toBe(false);
  });

  it('requires every ancestor ceiling to allow the actual call', () => {
    const ancestors = [{ allowedTools: ['run_command(npm *)'] }, { allowedTools: ['run_command(npm run *)'] }];
    expect(ancestors.map(patterns => checkRuntimeToolCallPatterns(patterns, 'run_command', { command: 'npm run test' }).allowed)).toEqual([true, true]);
    expect(ancestors.map(patterns => checkRuntimeToolCallPatterns(patterns, 'run_command', { command: 'npm install' }).allowed)).toEqual([true, false]);
  });

  it('keeps deny matching at the original name level', () => {
    const patterns = { allowedTools: ['*'], blockedTools: ['read_file(/workspace/private/**)', 'mcp__admin__*'] };
    expect(checkRuntimeToolCallPatterns(patterns, 'read_file', { path: '/workspace/public/file.txt' }).allowed).toBe(false);
    expect(checkRuntimeToolCallPatterns(patterns, 'mcp__admin__inspect', {}).allowed).toBe(false);
    expect(checkRuntimeToolCallPatterns(patterns, 'mcp__files__inspect', {}).allowed).toBe(true);
  });

  it('rechecks parameters changed by a hook', () => {
    const patterns = { allowedTools: ['write_file(/workspace/reports/**)'] };
    const original = { path: '/workspace/reports/result.txt', content: 'result' };
    const effective = { ...original, path: '/workspace/source/result.txt' };
    expect(checkRuntimeToolCallPatterns(patterns, 'write_file', original).allowed).toBe(true);
    expect(checkRuntimeToolCallPatterns(patterns, 'write_file', effective).allowed).toBe(false);
  });

  it.each([
    { allowedTools: null }, { allowedTools: [''] }, { allowedTools: [1] },
    { blockedTools: null }, { blockedTools: [' '] }, { blockedTools: [false] },
  ])('rejects malformed runtime metadata: %j', patterns => {
    const result = checkRuntimeToolCallPatterns(patterns as unknown as RuntimeToolCallPatterns, 'read_file', { path: '/workspace/file.txt' });
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reason).toContain('invalid');
  });

  it('preserves empty-list semantics and leaves immutable inputs unchanged', () => {
    const patterns = Object.freeze({ allowedTools: Object.freeze([]), blockedTools: Object.freeze([]) });
    const input = Object.freeze({ path: '/workspace/file.txt' });
    expect(checkRuntimeToolCallPatterns(patterns, 'read_file', input)).toEqual({ allowed: true });
    expect(input).toEqual({ path: '/workspace/file.txt' });
    expect(patterns).toEqual({ allowedTools: [], blockedTools: [] });
  });
});
