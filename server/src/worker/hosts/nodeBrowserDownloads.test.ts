import { EventEmitter } from 'node:events';
import type { CDPSession } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import { createNodeBrowserDownloads } from './nodeBrowserDownloads';

describe('node browser downloads', () => {
  it.each([
    ['unowned document with empty URL', false, ''],
    ['unowned document with malformed URL', false, 'not-a-valid-url'],
    ['same document with empty URL', true, ''],
    ['same document with malformed URL', true, 'not-a-valid-url'],
  ] as const)('cancels and discards a download for %s without failing the browser host', async (_label, sameDocument, url) => {
    const send = vi.fn(async () => ({}));
    const emitter = new EventEmitter();
    const session = Object.assign(emitter, { send }) as unknown as CDPSession;
    const failures: unknown[] = [];
    const env = {
      read: vi.fn(),
      write: vi.fn(),
      remove: vi.fn(),
      makeDirectories: vi.fn(),
    };
    const downloads = await createNodeBrowserDownloads({
      session,
      browserContextId: 'ctx-1',
      directory: '/work/tmp',
      workspace: '/work',
      maxBytes: 1024,
      env: env as never,
      sameDocument: async () => sameDocument,
      personDownload: () => undefined,
      notifyFailure: error => failures.push(error),
    });
    const controller = new AbortController();
    const armed = downloads.arm('f0', 'L1', { signal: controller.signal } as never);
    armed.settle();
    emitter.emit('Browser.downloadWillBegin', { guid: 'g1', frameId: 'f0', url, suggestedFilename: 'a.txt' });
    emitter.emit('Browser.downloadProgress', { guid: 'g1', state: 'canceled', receivedBytes: 0, totalBytes: 0 });
    await expect(downloads.join()).resolves.toBeUndefined();
    expect(failures).toEqual([]);
    expect(send).toHaveBeenCalledWith('Browser.cancelDownload', { guid: 'g1', browserContextId: 'ctx-1' });
    expect(downloads.list()).toEqual([expect.objectContaining({ downloadId: 'g1', state: 'cancelled' })]);
    expect(env.write).not.toHaveBeenCalled();
  });
});
