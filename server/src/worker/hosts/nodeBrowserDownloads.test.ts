import { EventEmitter } from 'node:events';
import type { CDPSession } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import { createNodeBrowserDownloads } from './nodeBrowserDownloads';

/** The downloads of a browser whose events the test emits, over a task environment whose file calls `env` answers. */
async function browserDownloads(env: object, sameDocument: () => Promise<boolean> = async () => true) {
  const send = vi.fn(async () => ({}));
  const emitter = new EventEmitter();
  const failures: unknown[] = [];
  const downloads = await createNodeBrowserDownloads({
    session: Object.assign(emitter, { send }) as unknown as CDPSession,
    browserContextId: 'ctx-1', directory: '/work/tmp', workspace: '/work', maxBytes: 1024, env: env as never,
    sameDocument, personDownload: () => undefined, notifyFailure: error => failures.push(error),
  });
  const controller = new AbortController();
  const armed = downloads.arm('f0', 'L1', { signal: controller.signal } as never);
  armed.settle();
  return { downloads, emitter, send, failures, armed, signal: controller.signal };
}

describe('node browser downloads', () => {
  it('answers a download whose file could not be written into the task folder as a failed action, and removes the file the browser wrote', async () => {
    const env = { read: vi.fn(async () => new Uint8Array(4)), write: vi.fn(async () => { throw new Error('No space left on device'); }),
      remove: vi.fn(async () => {}), makeDirectories: vi.fn(async () => {}) };
    const { downloads, emitter, failures, armed, signal } = await browserDownloads(env);
    emitter.emit('Browser.downloadWillBegin', { guid: 'g2', frameId: 'f0', url: 'https://shop.test/report.bin', suggestedFilename: 'report.bin' });
    await armed.arrived;
    // Chromium finished the download; writing it into the task folder fails.
    emitter.emit('Browser.downloadProgress', { guid: 'g2', state: 'completed', receivedBytes: 4, totalBytes: 4 });
    await expect(downloads.wait('g2', 1000, signal)).resolves.toMatchObject({
      started: true, complete: false, success: false, download: { downloadId: 'g2', state: 'interrupted' },
      message: 'The download did not finish. Nothing usable was saved.',
    });
    expect(env.write).toHaveBeenCalledWith('/work/downloads/g2-report.bin', expect.any(Uint8Array));
    expect(env.remove).toHaveBeenCalledWith('/work/tmp/g2');
    expect(failures).toEqual([]);
  });

  it('answers a download written into the task folder as saved when the file the browser wrote cannot be removed', async () => {
    const env = { read: vi.fn(async () => new Uint8Array(4)), write: vi.fn(async () => {}),
      remove: vi.fn(async () => { throw new Error('Permission denied'); }), makeDirectories: vi.fn(async () => {}) };
    const { downloads, emitter, failures, armed, signal } = await browserDownloads(env);
    emitter.emit('Browser.downloadWillBegin', { guid: 'g4', frameId: 'f0', url: 'https://shop.test/report.bin', suggestedFilename: 'report.bin' });
    await armed.arrived;
    emitter.emit('Browser.downloadProgress', { guid: 'g4', state: 'completed', receivedBytes: 4, totalBytes: 4 });
    const answer = await downloads.wait('g4', 1000, signal);
    expect(answer).toMatchObject({ started: true, complete: true,
      download: { downloadId: 'g4', state: 'completed', path: '/work/downloads/g4-report.bin' } });
    expect(answer).not.toHaveProperty('success');
    expect(answer.message).toBe('Saved to /work/downloads/g4-report.bin. The file is complete. '
      + 'The copy the browser downloaded first could not be removed.');
    expect(failures).toEqual([]);
  });

  it('gives the waiting action a download whose document could not be checked, as a failed action', async () => {
    const env = { read: vi.fn(), write: vi.fn(), remove: vi.fn(), makeDirectories: vi.fn() };
    const { downloads, emitter, send, failures, armed, signal } = await browserDownloads(env,
      async () => { throw new Error('Protocol error (Page.getFrameTree): Target closed'); });
    emitter.emit('Browser.downloadWillBegin', { guid: 'g3', frameId: 'f0', url: 'https://shop.test/report.bin', suggestedFilename: 'report.bin' });
    const claimed = await Promise.race([armed.arrived, downloads.join().then(() => undefined)]);
    expect(claimed?.id).toBe('g3');
    // Chromium ends the download the host cancelled.
    emitter.emit('Browser.downloadProgress', { guid: 'g3', state: 'canceled', receivedBytes: 0, totalBytes: 4 });
    await expect(downloads.wait('g3', 1000, signal)).resolves.toMatchObject({
      started: true, complete: false, success: false, download: { downloadId: 'g3', state: 'interrupted' },
    });
    expect(send).toHaveBeenCalledWith('Browser.cancelDownload', { guid: 'g3', browserContextId: 'ctx-1' });
    expect(env.write).not.toHaveBeenCalled();
    expect(failures).toEqual([]);
  });

  it.each([
    ['unowned document with empty URL', false, ''],
    ['unowned document with malformed URL', false, 'not-a-valid-url'],
    ['same document with empty URL', true, ''],
    ['same document with malformed URL', true, 'not-a-valid-url'],
  ] as const)('cancels and discards a download for %s without failing the browser host', async (_label, sameDocument, url) => {
    const env = { read: vi.fn(), write: vi.fn(), remove: vi.fn(), makeDirectories: vi.fn() };
    const { downloads, emitter, send, failures, signal } = await browserDownloads(env, async () => sameDocument);
    emitter.emit('Browser.downloadWillBegin', { guid: 'g1', frameId: 'f0', url, suggestedFilename: 'a.txt' });
    emitter.emit('Browser.downloadProgress', { guid: 'g1', state: 'canceled', receivedBytes: 0, totalBytes: 0 });
    await expect(downloads.join()).resolves.toBeUndefined();
    expect(failures).toEqual([]);
    expect(send).toHaveBeenCalledWith('Browser.cancelDownload', { guid: 'g1', browserContextId: 'ctx-1' });
    expect(downloads.list()).toEqual([expect.objectContaining({ downloadId: 'g1', state: 'cancelled' })]);
    // Waiting for a download that has ended without a file is a failed action.
    await expect(downloads.wait('g1', 10, signal)).resolves.toMatchObject({ started: true, complete: false, success: false });
    expect(env.write).not.toHaveBeenCalled();
  });
});
