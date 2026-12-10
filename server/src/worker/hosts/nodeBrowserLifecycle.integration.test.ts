import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
import type { Readable, Writable } from 'node:stream';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { BrowserPipe } from '../../daemon/browserPipe';
import { Screencast } from '../../daemon/screencast';
import { testDir } from '../../testing/fixtures';
import type { DaemonChannel, DaemonParams } from '../daemonChannel';
import { createNodeBrowserLifecycle } from './nodeBrowserLifecycle';

it('opens a private context over the environment pipe and inserts composed text into its displayed page', async () => {
  const executable = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
  await access(executable);
  const dir = testDir();
  const child = spawn(executable, ['--headless', '--remote-debugging-pipe', '--no-first-run', '--user-data-dir=' + dir.path],
    { stdio: ['ignore', 'ignore', 'inherit', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  const pipe = new BrowserPipe({ sink: child.stdio[3] as Writable, source: child.stdio[4] as Readable });
  const controller = new AbortController();
  const request = async (_method: string, params: DaemonParams<'env.cdp'>) =>
    params.op === 'read' ? pipe.read() : pipe.write(params.data);
  try {
    const host = await createNodeBrowserLifecycle({ daemon: { request: request as DaemonChannel['request'] },
      signal: controller.signal, artifactsDir: dir.path });
    try {
      const page = host.context.pages()[0];
      await page.setContent('<textarea autofocus></textarea>');
      const session = await host.context.newCDPSession(page);
      const cast = new Screencast(session);
      const frame = Promise.withResolvers<void>();
      const display = new AbortController();
      const transfer = cast.serve(async () => frame.resolve(), display.signal);
      try {
        await Promise.race([frame.promise, transfer]);
        await cast.input({ kind: 'frameAck', frameId: 1 });
        await cast.input({ kind: 'text', text: '项目记录' });
        expect(await page.locator('textarea').inputValue()).toBe('项目记录');
      } finally {
        display.abort();
        await transfer;
      }
    } finally {
      await host.close();
    }
  } finally {
    controller.abort();
    pipe.close();
    child.kill();
    await exited;
    dir.remove();
  }
}, 30_000);
