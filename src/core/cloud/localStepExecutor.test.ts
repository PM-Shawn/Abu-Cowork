import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openLocalStepRecords } from '../../../electron/cloud/localStepRecords.cjs';
import { registerBuiltinTools } from '@/core/tools/builtins';
import { StepOutcomeUnknownError } from './client';
import { createLocalStepExecutor, digestLocalStepInput, executeDeviceTool } from './localStepExecutor';
import request from '../../../protocol/fixtures/v1/localStep.run.request.json';
import { readFileTool } from '@/core/tools/definitions/fileTools';
import type { ToolFileAccess } from '@/core/tools/fileOperation';

let db: ReturnType<typeof openLocalStepRecords>;
beforeEach(() => { db = openLocalStepRecords(':memory:'); });
afterEach(() => db.close());
const journal = { serverId: 'server', records: async (action: string, params: Record<string, unknown>) => db.dispatch(action, params) };

it('asks on this computer before it saves a team or installs a server, and carries out no other builtin', async () => {
  registerBuiltinTools();
  const begin = vi.fn(async () => {});
  const asked: string[] = [];
  const run = (tool: string, input: Record<string, unknown>) => executeDeviceTool({ ...request.params, tool, input } as typeof request.params,
    async text => { asked.push(text); return false; }, new AbortController().signal, begin);

  await run('save_team', { name: 'Reports', leader: 'abu', members: [] });
  await run('manage_mcp_server', { action: 'install', name: 'github' });
  expect(asked).toEqual([expect.stringContaining('save_team (new expert team): Reports'), expect.stringContaining('manage_mcp_server (install): github')]);
  for (const tool of ['save_agent', 'run_command', 'write_file']) await expect(run(tool, {})).rejects.toThrow('unavailable');
  expect(begin).not.toHaveBeenCalled();
});

it('rejects a device file over 50 MiB before reading any content', async () => {
  const files = { exists: async () => true, stat: async () => ({ size: 50 * 1024 ** 2 + 1 }) };
  const result = await readFileTool.execute({ path: '/Documents/large.pdf' }, { files: files as ToolFileAccess, remoteDeviceRead: true });
  expect(result).toMatch(/50 MB/);
});

it('binds the answer to the exact request and shares the result between concurrent retries', async () => {
  let allowed = false;
  const writes: string[] = [];
  const run = createLocalStepExecutor({
    ...journal,
    deviceId: 'device-1', allowed: () => allowed,
    execute: async (params, confirm) => {
      const path = String(params.input.path);
      if (!await confirm(path)) return 'Declined';
      writes.push(path);
      return 'Contents';
    },
  });
  const params = request.params;
  expect(await run.invoke(params)).toEqual({ deferred: true });
  allowed = true;
  expect(await run.invoke(params)).toEqual({ approvalRequired: { toolName: 'read_device_file', summary: '/Users/me/notes.txt' } });
  const input = { path: '/Documents/second' };
  const changed = { ...params, input, argsSha256: await digestLocalStepInput(input) };
  const previous = { toolUseId: params.toolUseId, argsSha256: params.argsSha256 };
  expect(await run.invoke({ ...changed, approved: previous })).toEqual({ approvalRequired: { toolName: 'read_device_file', summary: input.path } });
  expect(writes).toEqual([]);
  const approved = { ...changed, approved: { ...previous, argsSha256: changed.argsSha256 } };
  expect(await Promise.all([run.invoke(approved), run.invoke(approved)])).toEqual([{ result: 'Contents' }, { result: 'Contents' }]);
  expect(writes).toEqual([input.path]);
});

it('releases only the denied confirmation on its original computer', async () => {
  const released: string[] = [];
  const firstClosed = Promise.withResolvers<void>();
  const run = createLocalStepExecutor({ ...journal, deviceId: 'device-1', allowed: () => true, execute: async (params, confirm) => {
    try {
      return await confirm('Read?') ? 'read' : 'declined';
    } finally { released.push(params.toolUseId); firstClosed.resolve(); }
  } });
  const params = { ...request.params, runId: 'run-a', stepId: JSON.stringify(['run-a', 'read-1']) };
  const other = { ...params, stepId: JSON.stringify(['run-a', 'read-2']), toolUseId: 'read-2' };
  await run.invoke(params);
  await run.invoke(other);
  const identity = { ...params, toolName: params.tool };
  await run.deny({ ...identity, deviceId: 'elsewhere' });
  await run.deny({ ...identity, argsSha256: '0'.repeat(64) });
  expect(released).toEqual([]);
  run.deny(identity);
  await firstClosed.promise;
  expect(released).toEqual(['read-1']);
  await run.deny(identity);
  expect(released).toEqual(['read-1']);
  run.dispose();
});

it('releases completed results and open confirmations at the end of their own run', async () => {
  const closed: string[] = [];
  const run = createLocalStepExecutor({ ...journal, deviceId: 'device-1', allowed: () => true, execute: async (params, confirm, signal) => {
    signal.addEventListener('abort', () => closed.push(params.toolUseId));
    if (params.toolUseId !== 'completed') await confirm('Read?');
    return 'contents';
  } });
  const params = { ...request.params, runId: 'run-a' };
  await run.invoke({ ...params, toolUseId: 'completed' });
  await run.invoke({ ...params, toolUseId: 'waiting' });
  await run.invoke({ ...params, runId: 'run-b', toolUseId: 'other' });
  run.releaseRun('run-a');
  expect(closed).toEqual(['completed', 'waiting']);
  expect(await run.invoke({ ...params, toolUseId: 'completed' })).toEqual({ result: 'contents' });
  await expect(run.invoke({ ...params, toolUseId: 'new' })).rejects.toThrow(/ended/);
  run.releaseRun('run-a');
  expect(closed).toEqual(['completed', 'waiting']);
  run.dispose();
  expect(closed).toEqual(['completed', 'waiting', 'other']);
});

it('replays a saved result after remote control is disabled without executing again', async () => {
  let allowed = true;
  let executions = 0;
  const connect = () => createLocalStepExecutor({ ...journal, deviceId: 'device-1', allowed: () => allowed,
    execute: async (_params, _confirm, _signal, begin) => { await begin(); executions++; return 'saved'; } });
  const first = connect();
  expect(await first.invoke(request.params)).toEqual({ result: 'saved' });
  first.dispose();
  allowed = false;
  const next = connect();
  expect(await next.invoke(request.params)).toEqual({ result: 'saved' });
  expect(await next.invoke({ ...request.params, toolUseId: 'new' })).toEqual({ deferred: true });
  expect(executions).toBe(1);
  next.dispose();
});

it('carries out a step whose result is unknown again only for a newer attempt', async () => {
  let executions = 0;
  const connect = () => createLocalStepExecutor({ ...journal, deviceId: 'device-1', allowed: () => true,
    execute: async (_params, _confirm, _signal, begin) => {
      await begin();
      executions++;
      if (executions === 1) throw new Error('The application stopped');
      return 'saved';
    } });
  const first = connect();
  await expect(first.invoke({ ...request.params, attempt: 0 })).rejects.toThrow('The application stopped');
  await expect(first.invoke({ ...request.params, attempt: 0 })).rejects.toThrow('The application stopped');
  first.dispose();
  const next = connect();
  await expect(next.invoke({ ...request.params, attempt: 0 })).rejects.toThrow('unknown');
  expect(executions).toBe(1);
  expect(await next.invoke({ ...request.params, attempt: 3 })).toEqual({ result: 'saved' });
  expect(await next.invoke({ ...request.params, attempt: 5 })).toEqual({ result: 'saved' });
  next.dispose();
  const later = connect();
  expect(await later.invoke({ ...request.params, attempt: 7 })).toEqual({ result: 'saved' });
  expect(executions).toBe(2);
  later.dispose();
});

it('says that the outcome is unknown only once the step may have run', async () => {
  let failAt: 'lookup' | 'before' | 'during' | 'complete' = 'before';
  let steps = 0;
  const run = createLocalStepExecutor({ ...journal, deviceId: 'device-1', allowed: () => true,
    records: async (action, params) => {
      if (action === `localStep.${failAt}`) throw new Error('The record cannot be used');
      return db.dispatch(action, params);
    },
    execute: async (_params, _confirm, _signal, begin) => {
      if (failAt === 'before') throw new Error('This tool is unavailable for a device step');
      await begin();
      if (failAt === 'during') throw new Error('Tool call failed: Connection closed');
      return 'saved';
    } });
  const failure = (at: typeof failAt) => {
    failAt = at;
    return run.invoke({ ...request.params, toolUseId: `step-${++steps}` }).then(() => undefined, (error: unknown) => error);
  };
  expect(await failure('before')).not.toBeInstanceOf(StepOutcomeUnknownError);
  for (const at of ['lookup', 'during', 'complete'] as const) expect(await failure(at)).toBeInstanceOf(StepOutcomeUnknownError);
  run.dispose();
});

it('shares a step that is still running with a newer attempt', async () => {
  const work = Promise.withResolvers<string>();
  let executions = 0;
  const run = createLocalStepExecutor({ ...journal, deviceId: 'device-1', allowed: () => true,
    execute: async (_params, _confirm, _signal, begin) => { await begin(); executions++; return work.promise; } });
  const replies = [run.invoke({ ...request.params, attempt: 0 }), run.invoke({ ...request.params, attempt: 3 })];
  await vi.waitFor(() => expect(executions).toBe(1));
  work.resolve('saved');
  expect(await Promise.all(replies)).toEqual([{ result: 'saved' }, { result: 'saved' }]);
  expect(executions).toBe(1);
  run.dispose();
});

it('keeps the result of the newest attempt when an earlier one ends late', () => {
  const step = { serverId: 'server', deviceId: 'device-1', conversationId: 'notes', tool: 'save_note', toolUseId: 'save', argsSha256: request.params.argsSha256 };
  db.dispatch('localStep.begin', { ...step, attempt: 0 });
  expect(() => db.dispatch('localStep.begin', { ...step, attempt: 0 })).toThrow('already started');
  db.dispatch('localStep.begin', { ...step, attempt: 3 });
  db.dispatch('localStep.complete', { ...step, attempt: 0, reply: { result: 'first' } });
  expect(() => db.dispatch('localStep.lookup', { ...step, attempt: 3 })).toThrow('unknown');
  db.dispatch('localStep.complete', { ...step, attempt: 3, reply: { result: 'second' } });
  expect(db.dispatch('localStep.lookup', { ...step, attempt: 5 })).toEqual({ result: 'second' });
});

it('reopens an unfinished confirmation and replays a completed result across connections', async () => {
  let executed = 0;
  const connect = () => createLocalStepExecutor({ ...journal, deviceId: 'device-1', allowed: () => true, execute: async (_params, confirm, _signal, beforeExecution) => {
    if (!await confirm('Read this file?')) return 'declined';
    await beforeExecution();
    executed++;
    return 'contents';
  } });
  const first = connect();
  const params = request.params;
  const question = await first.invoke(params);
  expect(question).toHaveProperty('approvalRequired');
  first.dispose();
  const next = connect();
  const approved = { ...params, approved: { toolUseId: params.toolUseId, argsSha256: params.argsSha256 } };
  expect(await next.invoke(approved)).toEqual(question);
  expect(executed).toBe(0);
  expect(await next.invoke(approved)).toEqual({ result: 'contents' });
  expect(executed).toBe(1);
  next.dispose();
  const reconnected = connect();
  expect(await reconnected.invoke(approved)).toEqual({ result: 'contents' });
  expect(executed).toBe(1);
  reconnected.dispose();
});
