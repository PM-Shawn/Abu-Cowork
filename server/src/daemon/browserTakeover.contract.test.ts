import { expect, it } from 'vitest';
import { methods, RpcErrorCode } from '@abu/protocol';
import request from '../../../protocol/fixtures/v1/browser.takeover.cancel.request.json';
import response from '../../../protocol/fixtures/v1/browser.takeover.cancel.response.json';
import { MethodRouter, type MethodContext } from '../link/session';
import { TransferRegistry } from '../link/transfers';
import { testStore } from '../testing/fixtures';
import { BrowserLogins } from './browserLogins';
import { BrowserTakeover, registerBrowserTakeoverMethods, TaskBrowserLogins } from './browserTakeover';
import type { RunService } from './runs';

it('withdraws a takeover offer the desktop never started, so the page can be opened again at once', async () => {
  const { store, clock, dispose } = testStore();
  try {
    const transfers = new TransferRegistry(clock);
    const takeover = new BrowserTakeover('tool-1', 'shop.example', { running: () => true, request: async () => ({ ok: true }) },
      new TaskBrowserLogins(new BrowserLogins(store)));
    const router = new MethodRouter();
    registerBrowserTakeoverMethods(router, () => ({ store, displayedBrowser: () => takeover }) as unknown as RunService, transfers);
    const call = async (method: string, deviceId: string, params: Record<string, unknown>) => {
      const name = 'browser.takeover.' + method;
      const args = { clientRequestId: crypto.randomUUID(), ...params } as never;
      const context = { device: { deviceId, type: 'desktop' } } as MethodContext;
      router.check(name, args, context.device);
      context.prepared = await router.preparation(name)?.(args, context);
      return router.get(name)!(args, context);
    };
    const open = async () => (await call('open', 'desktop-a', { conversationId: 'conversation-1' }) as { transferId: string }).transferId;

    const offered = await open();
    await expect(open()).rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
    const params = methods['browser.takeover.cancel'].params.parse({ ...request.params, transferId: offered });
    await expect(call('cancel', 'desktop-b', params)).rejects.toMatchObject({ code: RpcErrorCode.invalidRequest });
    expect(methods['browser.takeover.cancel'].result.parse(await call('cancel', 'desktop-a', params))).toEqual(response.result);
    expect(transfers.has(offered)).toBe(false);
    await expect(call('input', 'desktop-a', { conversationId: 'conversation-1', transferId: offered,
      input: { kind: 'frameAck', frameId: 1 } })).rejects.toMatchObject({ code: RpcErrorCode.invalidRequest });
    const reopened = await open();
    expect(reopened).not.toBe(offered);
    // An offer that already ended needs no withdrawal.
    expect(await call('cancel', 'desktop-a', params)).toEqual({ ok: true });
    expect(transfers.has(reopened)).toBe(true);
  } finally { dispose(); }
});
