import { expect, it, vi } from 'vitest';
import type { ToolFileAccess } from '@/core/tools/fileOperation';
import { runDocumentProbe } from '@/core/tools/fileRead/documentProbe';
import type { ToolExecutionContext } from '@/types';
import type { EnvExecResult } from './envFiles';
import { ENV_PYTHON, runEnvPython } from './envProgram';

const finished: EnvExecResult = { stdout: '{"ok":true}', stderr: '', exitCode: 0, timedOut: false, truncated: false };

function answering(result: Partial<EnvExecResult>) {
  const exec = vi.fn(async () => ({ ...finished, ...result }));
  const files = {
    stat: async () => ({ size: 10 }),
    runProcessor: (target: string, _program: string, args: readonly (string | null)[]) => runEnvPython({ exec }, target, args, 'use'),
  } as unknown as ToolFileAccess;
  return { exec, probe: () => runDocumentProbe('/workspace/a.pdf', 'pdf-read', {}, { files } as ToolExecutionContext) };
}

it('runs the image interpreter on the file, apart from modules of the task folders', async () => {
  const { exec } = answering({});
  expect(await runEnvPython({ exec }, '/workspace/a b.pdf', ['-c', 'code', null], 'use')).toEqual({ stdout: '{"ok":true}', stderr: '', code: 0 });
  expect(exec).toHaveBeenCalledExactlyOnceWith([ENV_PYTHON, '-I', '-c', 'code', '/workspace/a b.pdf'], {
    toolUseId: 'use', cwd: '/workspace', timeoutMs: 30_000, maxOutputBytes: 2_000_000,
  });
});

it('gives the document reader the answer of the program', async () => {
  expect(await answering({}).probe()).toMatchObject({ status: 'ok' });
});

it('tells the document reader about a program stopped at its time limit', async () => {
  expect(await answering({ stdout: '', exitCode: null, timedOut: true }).probe()).toEqual({ status: 'limit', detail: 'it ran for more than 30 seconds' });
});

it('tells the document reader about an answer that was cut', async () => {
  expect(await answering({ stdout: '{"ok":tr', truncated: true }).probe()).toEqual({ status: 'limit', detail: 'its answer was larger than a command may print' });
});

it.each([
  ['a program that failed', { exitCode: 2, stderr: 'boom' }, /did not run to its end: boom/],
  ['a program ended by a signal', { exitCode: null, stderr: '' }, /exit code 1/],
] as const)('fails the read for %s', async (_case, result, message) => {
  await expect(answering({ stdout: '', ...result }).probe()).rejects.toThrow(message);
});
