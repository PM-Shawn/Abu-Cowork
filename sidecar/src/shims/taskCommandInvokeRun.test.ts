import { describe, expect, it } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { RuntimeHost } from '@/core/agent/runtimeHost';
import { runtimeHostContext } from '../runtimeHostContext';
import { captureTaskCommandInvoke } from './taskCommandInvokeRun';

describe('runtime command owner capture', () => {
  it('captures the real runtime scope for later cleanup outside that scope', async () => {
    const calls: unknown[] = [];
    const operations = new AsyncLocalStorage<object>();
    const original = {};
    const host = {
      runId: 'runtime-owner', commandExecution: { commandIds: true },
      transport: { request: async (method: string, params: unknown) => {
        expect(operations.getStore()).toBe(original);
        calls.push({ method, params, current: runtimeHostContext.getStore()?.runId });
        return true;
      } },
    } as unknown as RuntimeHost;
    const invoke = operations.run(original, () => runtimeHostContext.run(host, () => captureTaskCommandInvoke()));
    expect(runtimeHostContext.getStore()).toBeUndefined();
    await operations.run({}, () => expect(invoke('abort_command', { commandId: 'original-command' })).resolves.toBe(true));
    expect(calls).toEqual([{ method: 'native.invoke', params: {
      runId: 'runtime-owner', cmd: 'abort_command', args: { commandId: 'original-command' },
    }, current: 'runtime-owner' }]);
    expect(runtimeHostContext.getStore()).toBeUndefined();
  });
});
