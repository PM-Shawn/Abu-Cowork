import { execFile, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Ends a Chromium a test started on `profile`, whatever it is doing; the profile can be removed afterwards. A Chromium
 * that gets SIGTERM in its first second can go on running, so it gets SIGKILL.
 */
export async function endChromium(chrome: ChildProcess, profile: string): Promise<void> {
  if (chrome.exitCode === null && chrome.signalCode === null) {
    const exited = once(chrome, 'exit');
    chrome.kill('SIGKILL');
    await exited;
  }
  await chromiumHelpersEnded(profile);
}

/**
 * Resolves once no helper process of a Chromium runs on its profile. The helpers (the storage and network services among
 * them) outlive the browser process for a moment and write into the profile meanwhile; every one names the profile on
 * its command line.
 */
async function chromiumHelpersEnded(profile: string): Promise<void> {
  const argument = '--user-data-dir=' + profile;
  for (let check = 0; check < 100; check++) {
    const listed = await new Promise<string>((resolve, reject) => execFile('ps', ['-ax', '-o', 'command='], { maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => error ? reject(error) : resolve(stdout)));
    if (!listed.split('\n').some(line => line.split(/\s+/).includes(argument))) return;
    await delay(50);
  }
  throw new Error(`Chromium helpers still run on ${profile} 5 s after the browser process ended`);
}
