/**
 * Unit tests for the `run_command` tool.
 *
 * `run_command` had ZERO test coverage before P1-3d-5. These tests (a) pin its
 * existing behavior (invoke('run_shell_command') arg construction, timeout
 * clamping, launcher sandbox-exemption, output formatting, sandbox-blocked
 * toast, error handling) and (b) cover the P1-3d-5 slice 2a refactor that
 * routes its two former direct store reads through ports
 * (`getWorkspaceReader()` + `getAuthorizedPathsReader()`) so the tool can be
 * bundled into the sidecar without dragging `useWorkspaceStore` /
 * `getAuthorizedWritablePaths` / the store-coupled toast into the bundle.
 * The port defaults return exactly what the direct reads returned, so shell
 * behavior is unchanged — these tests assert that contract via mocked ports.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { commandWorkingFolder, runCommandTool } from './commandTools';
import { format, getI18n } from '../../../i18n';
import { getWorkspaceReader } from '../../agent/ports/workspaceReader';
import { getAuthorizedPathsReader } from '../../agent/ports/authorizedPathsReader';
import { isSandboxEnabled, isNetworkIsolationEnabled } from '../../sandbox/config';
import { showSandboxBlockedToast } from '../../sandbox/recovery';
import { isWindows } from '../../../utils/platform';
import { LINES_OMITTED_LINE } from '../../context/truncation';
import type { CommandOutcome } from '../../../types';

vi.mock('../../../utils/platform', () => ({
  initPlatform: vi.fn(),
  isWindows: vi.fn(() => false),
  isMacOS: vi.fn(() => true),
  getPlatform: vi.fn(() => 'macos'),
  getShell: vi.fn(() => 'zsh'),
}));

vi.mock('../../../utils/pythonRuntime', () => ({
  // Pass-through: the resolved command equals the input command unless a test
  // overrides this — keeps assertions about the forwarded command literal.
  resolveCommandPython: vi.fn(async (c: string) => c),
}));

vi.mock('../../sandbox/config', () => ({
  isSandboxEnabled: vi.fn(() => true),
  isNetworkIsolationEnabled: vi.fn(() => false),
}));

vi.mock('../../sandbox/recovery', () => ({
  showSandboxBlockedToast: vi.fn(),
}));

vi.mock('../../agent/ports/workspaceReader', () => ({
  getWorkspaceReader: vi.fn(() => ({ getCurrentPath: () => null })),
}));

vi.mock('../../agent/ports/authorizedPathsReader', () => ({
  getAuthorizedPathsReader: vi.fn(() => ({ getAuthorizedWritablePaths: vi.fn(async () => []) })),
}));

/** Extract the single `run_shell_command` invoke payload (asserts exactly one). */
function shellPayload(): Record<string, unknown> {
  const calls = vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'run_shell_command');
  expect(calls).toHaveLength(1);
  return calls[0][1] as Record<string, unknown>;
}

function mockReader(currentPath: string | null): void {
  vi.mocked(getWorkspaceReader).mockReturnValue({ getCurrentPath: () => currentPath });
}

function mockAuthorized(paths: string[]): ReturnType<typeof vi.fn> {
  const spy = vi.fn(async () => paths);
  vi.mocked(getAuthorizedPathsReader).mockReturnValue({ getAuthorizedWritablePaths: spy });
  return spy;
}

describe('runCommandTool', () => {
  beforeEach(() => {
    (globalThis as typeof globalThis & {
      __ABU_SHELL__?: { mainSupervisesSidecar?: boolean };
    }).__ABU_SHELL__ = { mainSupervisesSidecar: true };
    vi.mocked(invoke).mockReset();
    vi.mocked(invoke).mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    vi.mocked(isWindows).mockReturnValue(false);
    vi.mocked(isSandboxEnabled).mockReturnValue(true);
    vi.mocked(isNetworkIsolationEnabled).mockReturnValue(false);
    vi.mocked(showSandboxBlockedToast).mockClear();
    mockReader(null);
    mockAuthorized([]);
  });

  afterEach(() => {
    delete (globalThis as typeof globalThis & {
      __ABU_SHELL__?: { mainSupervisesSidecar?: boolean };
    }).__ABU_SHELL__;
  });

  it('forwards the resolved command, clamps timeout, and merges workspace + authorized paths', async () => {
    mockAuthorized(['/auth/one']);

    await runCommandTool.execute(
      { command: 'ls -la', timeout: 500 },
      { workspacePath: '/ws' },
    );

    const p = shellPayload();
    expect(typeof p.commandId).toBe('string');
    expect(p.commandId).toMatch(/^run-command-/);
    expect(p.command).toBe('ls -la');
    expect(p.cwd).toBe('/ws'); // no input.cwd → falls back to workspacePath
    expect(p.timeout).toBe(300); // clamped from 500 to max 300
    expect(p.sandboxEnabled).toBe(true);
    expect(p.networkIsolation).toBe(false);
    // workspacePath first, then authorized paths.
    expect(p.extraWritablePaths).toEqual(['/ws', '/auth/one']);
  });

  it('does not add commandId to the locked Tauri run_shell_command payload when Electron markers are absent', async () => {
    delete (globalThis as typeof globalThis & {
      __ABU_SHELL__?: { mainSupervisesSidecar?: boolean };
    }).__ABU_SHELL__;

    await runCommandTool.execute(
      { command: 'ls -la', timeout: 30 },
      { workspacePath: '/ws' },
    );

    const p = shellPayload();
    expect(p.command).toBe('ls -la');
    expect(p.cwd).toBe('/ws');
    expect(p).not.toHaveProperty('commandId');
  });

  it('falls back to getWorkspaceReader().getCurrentPath() when context has no workspacePath', async () => {
    mockReader('/reader/ws');

    await runCommandTool.execute({ command: 'pwd' }, undefined);

    const p = shellPayload();
    expect(p.cwd).toBe('/reader/ws');
    expect(p.extraWritablePaths).toEqual(['/reader/ws']);
  });

  it('does not fall back to the global workspace for a scoped run with a null trusted workspace', async () => {
    mockReader('/reader/ws');

    await runCommandTool.execute(
      { command: 'pwd' },
      { authorizationScopeId: 'scope-1', workspacePath: null },
    );

    const p = shellPayload();
    expect(p.cwd).toBeNull();
    expect(p.extraWritablePaths).toEqual([]);
  });

  it('does not grant scoped Seatbelt writes just because the run has a workspacePath', async () => {
    mockAuthorized([]);

    await runCommandTool.execute(
      { command: 'touch pwned.txt' },
      { authorizationScopeId: 'scope-read-only', workspacePath: '/readonly/ws' },
    );

    const p = shellPayload();
    expect(p.cwd).toBe('/readonly/ws');
    expect(p.extraWritablePaths).toEqual([]);
  });

  it('passes only scoped write-authorized paths to Seatbelt for scoped runs', async () => {
    mockAuthorized(['/writable/ws']);

    await runCommandTool.execute(
      { command: 'touch ok.txt' },
      { authorizationScopeId: 'scope-write', workspacePath: '/readonly/ws' },
    );

    const p = shellPayload();
    expect(p.cwd).toBe('/readonly/ws');
    expect(p.extraWritablePaths).toEqual(['/writable/ws']);
  });

  it('does not fall back to the global workspace for a scoped run with no trusted workspace field', async () => {
    mockReader('/reader/ws');

    await runCommandTool.execute(
      { command: 'pwd' },
      { authorizationScopeId: 'scope-1' },
    );

    const p = shellPayload();
    expect(p.cwd).toBeNull();
    expect(p.extraWritablePaths).toEqual([]);
  });

  it('treats an empty authorization scope as explicit and does not fall back to the global workspace', async () => {
    mockReader('/reader/ws');

    await runCommandTool.execute(
      { command: 'pwd' },
      { authorizationScopeId: '' },
    );

    const p = shellPayload();
    expect(p.cwd).toBeNull();
    expect(p.extraWritablePaths).toEqual([]);
  });

  it('degrades to "no workspace" (cwd-less spawn) when the fallback reader throws — never fails the command (sidecar outside-run guard)', async () => {
    vi.mocked(getWorkspaceReader).mockReturnValue({
      getCurrentPath: () => {
        throw new Error('[sidecar] resolved outside a registered agent run');
      },
    });

    await runCommandTool.execute({ command: 'pwd' }, undefined);

    const p = shellPayload();
    expect(p.cwd).toBeNull();
    expect(p.extraWritablePaths).toEqual([]);
  });

  it('prefers an explicit input.cwd over the workspace path', async () => {
    await runCommandTool.execute({ command: 'pwd', cwd: '/explicit' }, { workspacePath: '/ws' });
    expect(shellPayload().cwd).toBe('/explicit');
  });

  // #855 re-check 8, item 2: the safety check (`registry.ts`) and the spawn use this one absolute folder.
  it.each([
    ['Library/LaunchAgents', '/Users/alice', '/Users/alice/Library/LaunchAgents'],
    ['./sub/../other', '/ws/proj', '/ws/proj/other'],
    ['..', '/ws/proj', '/ws'],
  ])('runs a relative cwd %s in the workspace %s, as one absolute path', async (cwd, workspacePath, expected) => {
    expect(commandWorkingFolder({ cwd }, { workspacePath })).toEqual({ cwd: expected });
    await runCommandTool.execute({ command: 'pwd', cwd }, { workspacePath });
    expect(shellPayload().cwd).toBe(expected);
  });

  it('[Windows] runs a relative cwd in the workspace, and an absolute one as given', async () => {
    vi.mocked(isWindows).mockReturnValue(true);
    const startup = 'AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup';
    await runCommandTool.execute({ command: 'Copy-Item C:\\x.bat .', cwd: startup }, { workspacePath: 'C:\\Users\\alice' });
    expect(shellPayload().cwd).toBe('C:/Users/alice/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup');
    expect(commandWorkingFolder({ cwd: 'D:\\proj' }, { workspacePath: 'C:\\Users\\alice' })).toEqual({ cwd: 'D:\\proj' });
  });

  it('refuses a relative cwd when there is no workspace, and runs nothing', async () => {
    const result = await runCommandTool.execute({ command: 'pwd', cwd: 'Library/LaunchAgents' }, undefined);
    expect(result).toBe(format(getI18n().toolErrors.relativeCwdWithoutWorkspace, { cwd: 'Library/LaunchAgents' }));
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'run_shell_command')).toHaveLength(0);
  });

  it('clamps timeout to a minimum of 1 second', async () => {
    await runCommandTool.execute({ command: 'ls', timeout: 0 }, undefined);
    expect(shellPayload().timeout).toBe(1);
  });

  it('exempts a macOS `open` launcher command from the sandbox and skips the authorized-paths fetch', async () => {
    const authSpy = mockAuthorized(['/auth/one']);

    await runCommandTool.execute({ command: 'open /Applications/Safari.app' }, { workspacePath: '/ws' });

    const p = shellPayload();
    expect(p.sandboxEnabled).toBe(false);
    // sandbox off → authorized-paths reader is NOT consulted, and only the
    // workspace path is passed as writable.
    expect(authSpy).not.toHaveBeenCalled();
    expect(p.extraWritablePaths).toEqual(['/ws']);
  });

  it('keeps Electron compound launcher commands sandboxed so later commands cannot inherit the exemption', async () => {
    await runCommandTool.execute(
      {
        command: `open -a "Notes" && touch /tmp/abu-launcher-regression`,
      },
      { workspacePath: '/ws' },
    );

    expect(shellPayload().sandboxEnabled).toBe(true);
  });

  it('preserves the legacy Tauri compound-launcher behavior while Electron migration is in progress', async () => {
    delete (globalThis as typeof globalThis & {
      __ABU_SHELL__?: { mainSupervisesSidecar?: boolean };
    }).__ABU_SHELL__;

    await runCommandTool.execute(
      {
        command: `open -a "Notes" && touch /tmp/abu-launcher-regression`,
      },
      { workspacePath: '/ws' },
    );

    expect(shellPayload().sandboxEnabled).toBe(false);
  });

  it('exempts a Windows `start` launcher command from the sandbox', async () => {
    vi.mocked(isWindows).mockReturnValue(true);

    await runCommandTool.execute({ command: 'start notepad.exe' }, undefined);

    expect(shellPayload().sandboxEnabled).toBe(false);
  });

  it('formats stdout, stderr, and the exit code into the result', async () => {
    vi.mocked(invoke).mockResolvedValue({ code: 2, stdout: 'the output', stderr: 'the warning' });

    const result = await runCommandTool.execute({ command: 'ls' }, undefined);

    expect(result).toContain('stdout:\nthe output');
    expect(result).toContain('stderr:\nthe warning');
    expect(result).toContain('exit code: 2');
  });

  it('shows the sandbox-blocked toast when a sandboxed command is blocked', async () => {
    vi.mocked(invoke).mockResolvedValue({
      code: 1,
      stdout: '',
      stderr: '[sandbox-blocked] file write blocked by sandbox policy',
    });

    await runCommandTool.execute({ command: 'cp a.txt /etc/b.txt' }, undefined);

    expect(showSandboxBlockedToast).toHaveBeenCalledWith('cp a.txt /etc/b.txt');
  });

  it('does not show the write toast when the sandbox blocked an exec', async () => {
    vi.mocked(invoke).mockResolvedValue({
      code: 1,
      stdout: '',
      stderr: '[sandbox-blocked] command execution blocked by sandbox policy (exec)\n\nzsh:1: operation not permitted: ps',
    });

    const result = await runCommandTool.execute({ command: 'ps aux | head' }, undefined);

    expect(showSandboxBlockedToast).not.toHaveBeenCalled();
    // The block still reaches the model through the tool result.
    expect(result).toContain('[sandbox-blocked] command execution blocked by sandbox policy (exec)');
  });

  it('does not show the write toast for an unclassified sandbox block', async () => {
    vi.mocked(invoke).mockResolvedValue({
      code: 1,
      stdout: '',
      stderr: '[sandbox-blocked] blocked by sandbox policy (unclassified)\n\noperation not permitted',
    });

    await runCommandTool.execute({ command: 'weird-tool' }, undefined);

    expect(showSandboxBlockedToast).not.toHaveBeenCalled();
  });

  it('returns task-local recovery metadata for blocked AppleScript instead of a path toast', async () => {
    const reportMetadata = vi.fn();
    const result = await runCommandTool.execute(
      { command: `osascript -e 'tell application "Notes" to make new note'` },
      { reportMetadata },
    );

    expect(result).toMatch(/^Error:/);
    expect(result).not.toContain('[sandbox-app-automation]');
    expect(result).toContain('Notes');
    expect(showSandboxBlockedToast).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(reportMetadata).toHaveBeenCalledWith({
      sandboxRecovery: {
        kind: 'app-automation',
        targetApp: 'Notes',
      },
    });
  });

  it('recovers from a kernel-level osascript denial when a wrapper bypassed preflight', async () => {
    vi.mocked(invoke).mockResolvedValue({
      code: 126,
      stdout: '',
      stderr: [
        '[sandbox-blocked] command execution blocked by sandbox policy (exec)',
        'zsh: operation not permitted: /usr/bin/osascript',
      ].join('\n'),
    });
    const reportMetadata = vi.fn();

    const result = await runCommandTool.execute(
      { command: `tool=osascript; "$tool" -e 'return 1'` },
      { reportMetadata },
    );

    expect(invoke).toHaveBeenCalledWith(
      'run_shell_command',
      expect.objectContaining({ command: expect.stringContaining('tool=osascript') }),
    );
    expect(result).toContain('Shell sandbox blocked');
    expect(showSandboxBlockedToast).not.toHaveBeenCalled();
    expect(reportMetadata).toHaveBeenCalledWith({
      sandboxRecovery: {
        kind: 'app-automation',
        targetApp: undefined,
      },
    });
  });

  it('allows explicit AppleScript when the user has disabled Shell sandbox protection', async () => {
    vi.mocked(isSandboxEnabled).mockReturnValue(false);

    const result = await runCommandTool.execute(
      { command: `osascript -e 'tell application "Notes" to count notes'` },
      undefined,
    );

    expect(result).toContain('exit code: 0');
    expect(shellPayload().sandboxEnabled).toBe(false);
  });

  it('preserves the legacy Tauri AppleScript execution path during coexistence', async () => {
    delete (globalThis as typeof globalThis & {
      __ABU_SHELL__?: { mainSupervisesSidecar?: boolean };
    }).__ABU_SHELL__;

    const result = await runCommandTool.execute(
      { command: `osascript -e 'tell application "Notes" to count notes'` },
      undefined,
    );

    expect(result).toContain('exit code: 0');
    expect(invoke).toHaveBeenCalledWith(
      'run_shell_command',
      expect.objectContaining({ command: expect.stringContaining('osascript') }),
    );
  });

  it('does not show the toast for a non-sandboxed (launcher) command even if stderr mentions sandbox', async () => {
    vi.mocked(invoke).mockResolvedValue({ code: 1, stdout: '', stderr: '[sandbox-blocked] x' });

    await runCommandTool.execute({ command: 'open /x' }, undefined);

    expect(showSandboxBlockedToast).not.toHaveBeenCalled();
  });

  it('returns an error string (never throws) when invoke rejects', async () => {
    vi.mocked(invoke).mockRejectedValue(new Error('spawn failed'));

    const result = await runCommandTool.execute({ command: 'ls' }, undefined);

    expect(typeof result).toBe('string');
    expect(result as string).toContain('Error executing command: spawn failed');
  });

  it('does not spawn when the abort signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    const result = await runCommandTool.execute(
      { command: 'sleep 60' },
      { workspacePath: '/ws', abortSignal: controller.signal },
    );

    expect(result).toContain('aborted before it started');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('sends abort_command for the active command id when the tool aborts mid-run', async () => {
    const controller = new AbortController();
    let resolveShell!: (value: unknown) => void;
    vi.mocked(invoke).mockImplementation(async (cmd, _args) => {
      if (cmd === 'run_shell_command') {
        return await new Promise((resolve) => {
          resolveShell = resolve;
        });
      }
      if (cmd === 'abort_command') return true;
      return { code: 0, stdout: '', stderr: '' };
    });

    const running = runCommandTool.execute(
      { command: 'sleep 60' },
      { workspacePath: '/ws', abortSignal: controller.signal },
    );

    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('run_shell_command', expect.objectContaining({ command: 'sleep 60' }));
    });
    const p = shellPayload();
    controller.abort();
    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('abort_command', { commandId: p.commandId });
    });
    resolveShell({ code: -1, stdout: '', stderr: '[Command aborted]' });

    const result = await running;
    expect(result).toContain('exit code: -1');
  });

  it('keeps the abort listener after a successful background command returns', async () => {
    const controller = new AbortController();
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === 'run_shell_command') return { code: 0, stdout: '服务已在后台启动', stderr: '' };
      if (cmd === 'abort_command') return true;
      return { code: 0, stdout: '', stderr: '' };
    });

    await runCommandTool.execute(
      { command: 'npm run dev', background: true },
      { workspacePath: '/ws', abortSignal: controller.signal, conversationId: 'c1' },
    );
    const p = shellPayload();

    controller.abort();

    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('abort_command', { commandId: p.commandId });
    });
  });

  it('appends the background command id to the result', async () => {
    vi.mocked(invoke).mockResolvedValue({
      code: 0,
      stdout: 'listening on 3000',
      stderr: '',
      backgroundCommandId: 'bg-0123abcd',
      running: true,
    });

    const result = await runCommandTool.execute(
      { command: 'npm run dev', background: true },
      { workspacePath: '/ws', conversationId: 'c1' },
    );

    expect(shellPayload().conversationId).toBe('c1');
    expect(result.split('\n').at(-1)).toBe(
      'Background command id: bg-0123abcd (still running). Use background_command_output to read later output, stop_background_command to stop it.',
    );
  });

  it('does not append the still-running line for a background command that already exited', async () => {
    vi.mocked(invoke).mockResolvedValue({
      code: 0,
      stdout: 'done',
      stderr: '',
      backgroundCommandId: 'bg-0123abcd',
      running: false,
    });

    const result = await runCommandTool.execute(
      { command: 'printf done', background: true },
      { workspacePath: '/ws', conversationId: 'c1' },
    );

    expect(result).toBe('stdout:\ndone\n\nexit code: 0');
  });

  it('reports an error for a background command without a conversation', async () => {
    const result = await runCommandTool.execute(
      { command: 'npm run dev', background: true },
      { workspacePath: '/ws' },
    );

    expect(result).toMatch(/^Error executing command: .*conversation/);
    expect(invoke).not.toHaveBeenCalledWith('run_shell_command', expect.anything());
  });

  // Regression test for a code-review finding (P1-3d-5 slice 2b): if the
  // sidecar's reverse `getAuthorizedPathsReader().getAuthorizedWritablePaths()`
  // RPC rejects (e.g. a dead shell<->sidecar transport), the whole outer
  // try/catch in execute() catches it and returns a clean error string —
  // execution never reaches `invoke('run_shell_command', ...)`, so no command
  // spawns. This is the accepted fail-closed behavior (decision made, not a
  // bug): an early, honest error is strictly better than silently proceeding
  // with an empty (under-authorized) writable-paths list. See
  // sidecar/src/localTools/index.ts's "P1-3d-5 slice 2b: run_command" doc
  // section for the full rationale.
  it('fails closed (never spawns the command) when the authorized-paths RPC rejects, with sandbox on', async () => {
    vi.mocked(getAuthorizedPathsReader).mockReturnValue({
      getAuthorizedWritablePaths: vi.fn(async () => {
        throw new Error('authorized-paths RPC transport down');
      }),
    });

    const result = await runCommandTool.execute({ command: 'ls -la' }, { workspacePath: '/ws' });

    expect(typeof result).toBe('string');
    expect(result as string).toContain('Error executing command');
    expect(invoke).not.toHaveBeenCalledWith('run_shell_command', expect.anything());
  });

  describe('command outcome record', () => {
    /** The one `commandOutcome` reported to `reportMetadata`. */
    function outcomeOf(reportMetadata: ReturnType<typeof vi.fn>): CommandOutcome {
      const records = reportMetadata.mock.calls
        .map(([metadata]) => (metadata as { commandOutcome?: CommandOutcome }).commandOutcome)
        .filter((outcome): outcome is CommandOutcome => outcome !== undefined);
      expect(records).toHaveLength(1);
      return records[0];
    }

    /** Lines `${prefix} 1` … `${prefix} n`, each padded so the text is over the character budget. */
    function numberedLines(prefix: string, count: number): string {
      return Array.from({ length: count }, (_, i) => `${prefix} ${i + 1} ${'.'.repeat(40)} ${prefix} ${i + 1}`).join('\n');
    }

    it('records the exit code and both sections', async () => {
      vi.mocked(invoke).mockResolvedValue({ code: 2, stdout: ' out\n', stderr: 'warn ' });
      const reportMetadata = vi.fn();

      const result = await runCommandTool.execute({ command: 'ls' }, { reportMetadata }) as string;

      expect(reportMetadata).toHaveBeenCalledTimes(1);
      expect(reportMetadata).toHaveBeenCalledWith({
        commandOutcome: { exitCode: 2, stdout: [8, 11], stderr: [21, 25] },
      });
      expect(result.slice(8, 11)).toBe('out');
      expect(result.slice(21, 25)).toBe('warn');
    });

    it('records only the section that has text', async () => {
      const output = { code: 0, stdout: 'line one\nline two\n', stderr: '' };
      vi.mocked(invoke).mockResolvedValue(output);
      const reportMetadata = vi.fn();

      const result = await runCommandTool.execute({ command: 'ls' }, { reportMetadata }) as string;

      const outcome = outcomeOf(reportMetadata);
      expect(outcome).not.toHaveProperty('stderr');
      expect(result.slice(...outcome.stdout!)).toBe(output.stdout.trim());
    });

    it('records an exit code without sections for a silent command', async () => {
      const reportMetadata = vi.fn();

      await runCommandTool.execute({ command: 'true' }, { reportMetadata });

      expect(reportMetadata).toHaveBeenCalledWith({ commandOutcome: { exitCode: 0 } });
    });

    it('records the sections by position when stdout itself contains a stderr heading', async () => {
      vi.mocked(invoke).mockResolvedValue({ code: 0, stdout: 'a\n\nstderr:\nb', stderr: 'c' });
      const reportMetadata = vi.fn();

      const result = await runCommandTool.execute({ command: 'ls' }, { reportMetadata }) as string;

      const outcome = outcomeOf(reportMetadata);
      expect(result.slice(...outcome.stdout!)).toBe('a\n\nstderr:\nb');
      expect(result.slice(...outcome.stderr!)).toBe('c');
    });

    it('counts the app automation recovery notice before the sections', async () => {
      const output = {
        code: 126,
        stdout: '',
        stderr: [
          '[sandbox-blocked] command execution blocked by sandbox policy (exec)',
          'zsh: operation not permitted: /usr/bin/osascript',
        ].join('\n'),
      };
      vi.mocked(invoke).mockResolvedValue(output);
      const reportMetadata = vi.fn();

      const result = await runCommandTool.execute(
        { command: `tool=osascript; "$tool" -e 'return 1'` },
        { reportMetadata },
      ) as string;

      expect(reportMetadata).toHaveBeenCalledTimes(2);
      expect(reportMetadata).toHaveBeenCalledWith({
        sandboxRecovery: { kind: 'app-automation', targetApp: undefined },
      });
      const outcome = outcomeOf(reportMetadata);
      expect(outcome.stderr![0]).toBeGreaterThan(0);
      expect(result.slice(...outcome.stderr!)).toBe(output.stderr.trim());
    });

    it('marks a background start', async () => {
      vi.mocked(invoke).mockResolvedValue({
        code: 0,
        stdout: 'listening on 3000',
        stderr: '',
        backgroundCommandId: 'bg-0123abcd',
        running: true,
      });
      const reportMetadata = vi.fn();

      await runCommandTool.execute(
        { command: 'npm run dev', background: true },
        { workspacePath: '/ws', conversationId: 'c1', reportMetadata },
      );

      const outcome = outcomeOf(reportMetadata);
      expect(outcome.background).toBe(true);
      expect(outcome.exitCode).toBe(0);
    });

    it('records nothing when the command host rejects', async () => {
      vi.mocked(invoke).mockRejectedValue(new Error('spawn failed'));
      const reportMetadata = vi.fn();

      await runCommandTool.execute({ command: 'ls' }, { reportMetadata });

      expect(reportMetadata).not.toHaveBeenCalled();
    });

    it('records nothing when the preflight blocks the command', async () => {
      const reportMetadata = vi.fn();

      await runCommandTool.execute(
        { command: `osascript -e 'tell application "Notes" to make new note'` },
        { reportMetadata },
      );

      expect(reportMetadata).toHaveBeenCalledTimes(1);
      expect(reportMetadata.mock.calls[0][0]).not.toHaveProperty('commandOutcome');
    });

    it('bounds each section before joining and records the bounded positions', async () => {
      vi.mocked(invoke).mockResolvedValue({ code: 1, stdout: numberedLines('out', 400), stderr: numberedLines('err', 400) });
      const reportMetadata = vi.fn();

      const result = await runCommandTool.execute({ command: 'ls' }, { reportMetadata }) as string;

      const outcome = outcomeOf(reportMetadata);
      const stdout = result.slice(...outcome.stdout!);
      const stderr = result.slice(...outcome.stderr!);
      expect(result.split('\n').filter((line) => LINES_OMITTED_LINE.test(line))).toHaveLength(2);
      expect(stdout.split('\n').filter((line) => LINES_OMITTED_LINE.test(line))).toHaveLength(1);
      expect(stderr.split('\n').filter((line) => LINES_OMITTED_LINE.test(line))).toHaveLength(1);
      expect(stdout.startsWith('out 1 ')).toBe(true);
      expect(stdout.endsWith(' out 400')).toBe(true);
      expect(stderr.startsWith('err 1 ')).toBe(true);
      expect(stderr.endsWith(' err 400')).toBe(true);
      expect(stdout.length + stderr.length).toBeLessThanOrEqual(15000);
    });

    it('gives stderr at most half of the budget', async () => {
      vi.mocked(invoke).mockResolvedValue({ code: 1, stdout: numberedLines('out', 2000), stderr: 'e1\ne2' });
      const reportMetadata = vi.fn();

      const result = await runCommandTool.execute({ command: 'ls' }, { reportMetadata }) as string;

      const outcome = outcomeOf(reportMetadata);
      expect(result.slice(...outcome.stderr!)).toBe('e1\ne2');
      expect(result.slice(...outcome.stdout!).length).toBeLessThanOrEqual(15000 - 5);
    });

    it('keeps a short output whole', async () => {
      vi.mocked(invoke).mockResolvedValue({ code: 0, stdout: 'a\nb', stderr: 'c' });

      const result = await runCommandTool.execute({ command: 'ls' }, { reportMetadata: vi.fn() });

      expect(result).toBe('stdout:\na\nb\n\nstderr:\nc\n\nexit code: 0');
    });
  });
});
