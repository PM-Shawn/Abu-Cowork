import path from 'node:path';
import stripAnsi from 'strip-ansi';
import { backgroundCommandOutputTool, stopBackgroundCommandTool } from '@/core/tools/definitions/backgroundCommandTools';
import { formatCommandResult } from '@/core/tools/definitions/commandTools';
import type { ToolDefinition, ToolExecutionContext } from '@/types';
import type { DaemonChannel, DaemonResult } from '../daemonChannel';
import { ENV_WORKSPACE, toEnvPath, type EnvFiles } from './envFiles';

type Daemon = Pick<DaemonChannel, 'request'>;

function commandOptions(input: Record<string, unknown>, toolUseId: string) {
  if (typeof input.command !== 'string' || !input.command.trim()) throw new TypeError('A command is required');
  if (input.cwd !== undefined && typeof input.cwd !== 'string') throw new TypeError('Invalid command directory');
  const cwd = path.posix.resolve(ENV_WORKSPACE, input.cwd || '.');
  toEnvPath(cwd);
  const seconds = input.timeout ?? 30;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) throw new TypeError('Invalid timeout');
  return { toolUseId, cmd: ['/bin/sh', '-c', input.command], cwd, env: {}, timeoutMs: Math.round(Math.min(300, Math.max(1, seconds)) * 1000),
    maxOutputBytes: 1024 * 1024 };
}

export async function runEnvCommand(env: EnvFiles, input: Record<string, unknown>, toolUseId: string, context?: ToolExecutionContext) {
  const options = commandOptions(input, toolUseId);
  const result = await env.exec(options.cmd, options);
  const stderr = [result.stderr, result.timedOut ? `Command timed out after ${options.timeoutMs / 1000} seconds` : '',
    result.truncated ? 'Output was truncated' : ''].filter(Boolean).join('\n');
  return formatCommandResult({ stdout: result.stdout, stderr, code: result.exitCode ?? -1 }, context);
}

export async function startEnvJob(daemon: Daemon, input: Record<string, unknown>, toolUseId: string) {
  const result = await daemon.request('env.job.start', { ...commandOptions(input, toolUseId), background: true });
  const state = await daemon.request('env.job.read', { jobId: result.jobId, offset: 0 });
  return [`Background command id: ${result.jobId}`, describeOutput(state, 200),
    ...(state.done ? [] : ['Use background_command_output to read its output or stop_background_command to stop it.'])].join('\n');
}

function describeOutput(result: DaemonResult<'env.job.read'>, tail: number) {
  return [`status: ${result.status}`, ...(result.exitCode === null ? [] : [`exit code: ${result.exitCode}`]),
    ...(result.interrupted ? ['The server interrupted this command. Previously received output follows.'] : []),
    ...(result.truncated ? ['Earlier output was discarded.'] : []),
    stripAnsi(result.output).trimEnd().split('\n').slice(-tail).join('\n')].join('\n');
}

export function createEnvJobTools(daemon: Daemon): ToolDefinition[] {
  return [{
    ...backgroundCommandOutputTool, location: 'server', externalEffect: 'none',
    description: 'Read a task environment background command by id. Returns status, exit code and recent output lines.',
    inputSchema: { ...backgroundCommandOutputTool.inputSchema, required: ['id'] },
    execute: async input => {
      if (typeof input.id !== 'string' || !input.id) throw new TypeError('A background command id is required');
      const tail = input.tail_lines ?? 200;
      if (typeof tail !== 'number' || !Number.isSafeInteger(tail) || tail < 1) throw new RangeError('Invalid tail_lines');
      const result = await daemon.request('env.job.read', { jobId: input.id, offset: 0 });
      return `id: ${input.id}\n${describeOutput(result, tail)}`;
    },
  }, {
    ...stopBackgroundCommandTool, location: 'server', externalEffect: 'none',
    execute: async input => {
      if (typeof input.id !== 'string' || !input.id) throw new TypeError('A background command id is required');
      await daemon.request('env.job.stop', { jobId: input.id });
      return `Stop requested for background command ${input.id}.`;
    },
  }];
}
