import path from 'node:path';
import stripAnsi from 'strip-ansi';
import { z } from 'zod';
import { daemonMethods } from '@abu/protocol/worker';
import { backgroundCommandOutputTool, stopBackgroundCommandTool } from '@/core/tools/definitions/backgroundCommandTools';
import { formatCommandResult } from '@/core/tools/definitions/commandTools';
import type { ToolDefinition, ToolExecutionContext } from '@/types';
import type { DaemonChannel, DaemonResult } from '../daemonChannel';
import { ENV_WORKSPACE, isEnvPath, type EnvFiles } from './envFiles';
import { boundCommandOutput } from './outputBounds';

type Daemon = Pick<DaemonChannel, 'request'>;

export const commandInput = z.strictObject({
  command: z.string().refine(value => value.trim().length > 0 && !value.includes('\0'), 'Invalid command'),
  cwd: z.string().default('.').transform(value => path.posix.resolve(ENV_WORKSPACE, value))
    .refine(value => isEnvPath(value) && !value.includes('\0'), 'Invalid command directory'),
  timeout: z.number().default(30),
  background: z.boolean().optional(),
  /** The step title a person reads; it stays in the recorded call and the command never sees it. */
  purpose: z.string().optional(),
});

function commandOptions(input: Record<string, unknown>, toolUseId: string) {
  const { command, cwd, timeout } = commandInput.parse(input);
  return { toolUseId, cmd: ['/bin/sh', '-c', command], cwd, env: {}, timeoutMs: Math.round(Math.min(300, Math.max(1, timeout)) * 1000),
    maxOutputBytes: 1024 * 1024 };
}

export async function runEnvCommand(env: EnvFiles, input: Record<string, unknown>, toolUseId: string, context?: ToolExecutionContext) {
  const options = commandOptions(input, toolUseId);
  const result = await env.exec(options.cmd, options);
  const stderr = [result.stderr, result.timedOut ? `Command timed out after ${options.timeoutMs / 1000} seconds` : '',
    result.truncated ? 'Output was truncated' : ''].filter(Boolean).join('\n');
  const bounded = boundCommandOutput(result.stdout.trim(), stderr.trim());
  return formatCommandResult({ ...bounded, code: result.exitCode ?? -1 }, context);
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
      const params = daemonMethods['env.job.read'].params.safeParse({ jobId: input.id, offset: 0 });
      if (!params.success) return 'Error: A background command id is required';
      const tail = input.tail_lines === undefined ? 200 : input.tail_lines;
      if (typeof tail !== 'number' || !Number.isSafeInteger(tail) || tail < 1) return 'Error: Invalid tail_lines';
      const result = await daemon.request('env.job.read', params.data);
      return `id: ${params.data.jobId}\n${describeOutput(result, tail)}`;
    },
  }, {
    ...stopBackgroundCommandTool, location: 'server', externalEffect: 'none',
    execute: async input => {
      const params = daemonMethods['env.job.stop'].params.safeParse({ jobId: input.id });
      if (!params.success) return 'Error: A background command id is required';
      await daemon.request('env.job.stop', params.data);
      return `Stop requested for background command ${params.data.jobId}.`;
    },
  }];
}
