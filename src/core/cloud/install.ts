/**
 * The install commands the 「连接服务器」 page shows (tech plan §5): the app asks both download
 * mirrors for `latest.json` at once and builds the commands from the first that answers within
 * 3 seconds, so a server in mainland China and one abroad each get a mirror that works for it.
 */

import { z } from 'zod';

const release = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/).max(128) });

export interface DownloadMirror {
  /** The host, with a folder where there is one, that serves `install.sh`, `install.ps1` and `latest.json`. */
  domain: string;
  /** The container registry that holds `abu-server`. */
  registry: string;
}

/** Where `.github/workflows/release.yml` publishes the server; Abu has one mirror, in mainland China. */
export const DOWNLOAD_MIRRORS: { cn: DownloadMirror | null; global: DownloadMirror | null } = {
  cn: { domain: 'abu-agent.oss-cn-beijing.aliyuncs.com/server', registry: 'ghcr.io/pm-shawn' },
  global: null,
};

export const LATEST_TIMEOUT_MS = 3_000;

export interface InstallCommands {
  unix: string;
  windows: string;
  docker: string;
}

type ReleaseMirror = DownloadMirror & { version: string };

export function installCommands(mirror: ReleaseMirror): InstallCommands {
  return {
    unix: `curl -fsSL https://${mirror.domain}/install.sh | sudo sh`,
    windows: `irm https://${mirror.domain}/install.ps1 | iex`,
    docker: [
      'docker run -d --name abu --restart unless-stopped \\',
      '  -v /var/run/docker.sock:/var/run/docker.sock \\',
      '  -v abu-data:/var/lib/abu \\',
      '  -e ABU_TASK_RUNTIME=runsc \\',
      '  -e ABU_HOST_SUBNETS \\',
      `  ${mirror.registry}/abu-server:${mirror.version}`,
      'docker logs abu',
    ].join('\n'),
  };
}

/** The mirror whose `latest.json` answers first; null when none is configured or none answers in time. */
export async function pickDownloadMirror(
  fetchLatest: (url: string, signal: AbortSignal) => Promise<Response>,
  mirrors: { cn: DownloadMirror | null; global: DownloadMirror | null } = DOWNLOAD_MIRRORS,
): Promise<ReleaseMirror | null> {
  const candidates = [mirrors.cn, mirrors.global].filter((mirror): mirror is DownloadMirror => mirror !== null);
  if (candidates.length === 0) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LATEST_TIMEOUT_MS);
  const attempts = candidates.map(async (mirror) => {
    const response = await fetchLatest(`https://${mirror.domain}/latest.json`, controller.signal);
    if (!response.ok) throw new Error(`latest.json answered ${response.status}`);
    return { ...mirror, ...release.parse(await response.json()) };
  });
  // The first mirror that answers wins; when every one fails or times out the page shows none.
  const [first] = await Promise.allSettled([Promise.any(attempts)]);
  clearTimeout(timer);
  controller.abort();
  return first.status === 'fulfilled' ? first.value : null;
}
