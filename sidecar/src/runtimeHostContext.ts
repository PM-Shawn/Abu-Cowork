import { AsyncLocalStorage } from 'node:async_hooks';
import type { RuntimeHost } from '@/core/agent/runtimeHost';

export const runtimeHostContext = new AsyncLocalStorage<RuntimeHost>();

export function currentRuntimeHost(): RuntimeHost | undefined {
  return runtimeHostContext.getStore();
}
