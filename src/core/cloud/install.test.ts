import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { DOWNLOAD_MIRRORS, installCommands, LATEST_TIMEOUT_MS, pickDownloadMirror, type DownloadMirror } from './install';

const CN: DownloadMirror = { domain: 'dl.cn.example', registry: 'registry.cn.example/abu' };
const GLOBAL: DownloadMirror = { domain: 'dl.example', registry: 'ghcr.example/abu' };

/** Answers each `latest.json` after the given delay, or never when the delay is null. */
function latestAnswering(delays: Record<string, number | null>, status = 200) {
  return vi.fn((url: string, signal: AbortSignal) => new Promise<Response>((resolve, reject) => {
    const delay = delays[new URL(url).host];
    signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    if (delay !== null) setTimeout(() => resolve(Response.json({ version: '1.2.3' }, { status })), delay);
  }));
}

describe('pickDownloadMirror', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('takes the mirror whose latest.json answers first', async () => {
    const fetchLatest = latestAnswering({ 'dl.cn.example': 800, 'dl.example': 200 });
    const picked = pickDownloadMirror(fetchLatest, { cn: CN, global: GLOBAL });
    await vi.advanceTimersByTimeAsync(200);
    expect(await picked).toEqual({ ...GLOBAL, version: '1.2.3' });
    expect(fetchLatest.mock.calls.map(([url]) => url)).toEqual(['https://dl.cn.example/latest.json', 'https://dl.example/latest.json']);
  });

  it('skips a mirror that answers with an error', async () => {
    const fetchLatest = vi.fn(async (url: string) => Response.json({ version: '1.2.3' }, { status: url.includes('dl.cn.example') ? 503 : 200 }));
    expect(await pickDownloadMirror(fetchLatest, { cn: CN, global: GLOBAL })).toEqual({ ...GLOBAL, version: '1.2.3' });
  });

  it('gives none when no mirror answers within 3 seconds', async () => {
    const picked = pickDownloadMirror(latestAnswering({ 'dl.cn.example': null, 'dl.example': null }), { cn: CN, global: GLOBAL });
    await vi.advanceTimersByTimeAsync(LATEST_TIMEOUT_MS);
    expect(await picked).toBeNull();
  });

  it('gives none without asking when no mirror is configured', async () => {
    const fetchLatest = vi.fn();
    expect(await pickDownloadMirror(fetchLatest, { cn: null, global: null })).toBeNull();
    expect(fetchLatest).not.toHaveBeenCalled();
  });
});

describe('DOWNLOAD_MIRRORS', () => {
  it('names the address and the registry the release workflow publishes the server to', async () => {
    const linesOf = (name: string) => fs.readFileSync(path.join(process.cwd(), '.github/workflows', name), 'utf8')
      .split(/\r?\n/).map(line => line.trim());
    const release = linesOf('release.yml');
    const fetchLatest = vi.fn(async () => Response.json({ version: '1.2.3' }));
    const mirror = (await pickDownloadMirror(fetchLatest))!;
    expect(mirror).toEqual({ ...DOWNLOAD_MIRRORS.cn, version: '1.2.3' });
    expect(fetchLatest).toHaveBeenCalledExactlyOnceWith(`https://${mirror.domain}/latest.json`, expect.any(AbortSignal));
    expect(release).toContain(`download-base: https://${mirror.domain}`);
    expect(release).toContain(`--base https://${mirror.domain}`);
    // The images are published under the owner of the repository, whose name a container registry takes in lower case.
    expect(linesOf('cloud-environment.yml')).toContain('REGISTRY: ghcr.io/${{ github.repository_owner }}');
    expect(mirror.registry).toBe('ghcr.io/pm-shawn');
  });
});

describe('installCommands', () => {
  it('builds the two install commands and the Docker usage from one mirror', () => {
    const commands = installCommands({ ...CN, version: '1.2.3' });
    expect(commands.unix).toBe('curl -fsSL https://dl.cn.example/install.sh | sudo sh');
    expect(commands.windows).toBe('irm https://dl.cn.example/install.ps1 | iex');
    expect(commands.docker).toContain('registry.cn.example/abu/abu-server:1.2.3');
    expect(commands.docker).toContain('-e ABU_HOST_SUBNETS');
    expect(commands.docker).toContain('-v abu-data:/var/lib/abu');
    expect(commands.docker.split('\n').at(-1)).toBe('docker logs abu');
  });
});
