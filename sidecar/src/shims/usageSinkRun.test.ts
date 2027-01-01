import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeHost } from '@/core/agent/runtimeHost';
import type { UsageAttempt } from '@/core/llm/usageAccounting';
import { runtimeHostContext } from '../runtimeHostContext';
import { encodeUsageFrame } from '../usageFrame';
import { emitUsageAttempt } from './usageSinkRun';

const attempt = { schemaVersion: 1, attemptId: 'attempt-1' } as unknown as UsageAttempt;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('usageSinkRun', () => {
  it('writes a usage frame to stdout without a runtime host', () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    emitUsageAttempt(attempt);
    expect(write).toHaveBeenCalledWith(`${encodeUsageFrame(attempt)}\n`);
  });

  it('hands the snapshot to the runtime host and leaves stdout alone', () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const notified: Array<{ method: string; params: unknown }> = [];
    const host = {
      transport: { request: async () => null, notify: (method: string, params: unknown) => { notified.push({ method, params }); }, drain: async () => {} },
    } as unknown as RuntimeHost;
    runtimeHostContext.run(host, () => emitUsageAttempt(attempt));
    expect(notified).toEqual([{ method: 'usage.record', params: attempt }]);
    expect(write).not.toHaveBeenCalled();
  });
});
