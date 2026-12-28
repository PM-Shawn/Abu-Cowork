import type { ToolFileAccess } from '@/core/tools/fileOperation';
import { PROBE_TIMEOUT_SECONDS } from '@/core/tools/fileRead/documentProbe';
import { ENV_WORKSPACE, type EnvFiles } from './envFiles';

/** The interpreter of the task image that holds the libraries of the document reader (server/image/task.Dockerfile). */
export const ENV_PYTHON = '/opt/venv/bin/python3';
/** Bytes a file program may print, as on the computer (electron/commandHost.cjs). */
const MAX_OUTPUT_BYTES = 2_000_000;

type ProgramOutput = Awaited<ReturnType<ToolFileAccess['runProcessor']>>;

/**
 * Runs a Python program of a file tool inside the task environment on `target`, which takes
 * the place of the `null` argument. `-I` keeps modules of the task's own folders out of it.
 * The answer has the form the computer's command host gives: a stopped program and a cut
 * output carry the host's marks, which the document reader looks for.
 */
export async function runEnvPython(env: Pick<EnvFiles, 'exec'>, target: string, args: readonly (string | null)[], toolUseId: string, signal?: AbortSignal): Promise<ProgramOutput> {
  const result = await env.exec([ENV_PYTHON, '-I', ...args.map(arg => arg ?? target)], {
    toolUseId, cwd: ENV_WORKSPACE, timeoutMs: PROBE_TIMEOUT_SECONDS * 1000, maxOutputBytes: MAX_OUTPUT_BYTES, signal,
  });
  if (result.timedOut) {
    return { stdout: result.stdout, stderr: `${result.stderr}\n[Command timed out after ${PROBE_TIMEOUT_SECONDS}s and was killed]`, code: 1 };
  }
  return {
    stdout: result.truncated ? `${result.stdout}\n[truncated: output too large]` : result.stdout,
    stderr: result.stderr,
    code: result.exitCode ?? 1,
  };
}
