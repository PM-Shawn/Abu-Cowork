/**
 * The install commands the 「连接服务器」 page shows (tech plan §5): the app asks both download
 * mirrors for `latest.json` at once and builds the commands from the first that answers within
 * 3 seconds, so a server in mainland China and one abroad each get a mirror that works for it.
 */

export interface DownloadMirror {
  /** Serves `install.sh`, `install.ps1` and `latest.json`. */
  domain: string;
  /** The container registry that holds `abu-server`. */
  registry: string;
}

/** Abu's two mirrors; empty until the project registers them (W12 publishes the scripts). */
export const DOWNLOAD_MIRRORS: { cn: DownloadMirror | null; global: DownloadMirror | null } = { cn: null, global: null };

export const LATEST_TIMEOUT_MS = 3_000;

export interface InstallCommands {
  unix: string;
  windows: string;
  docker: string;
}

export function installCommands(mirror: DownloadMirror): InstallCommands {
  return {
    unix: `curl -fsSL https://${mirror.domain}/install.sh | sudo sh`,
    windows: `irm https://${mirror.domain}/install.ps1 | iex`,
    docker: [
      'docker run -d --name abu --restart unless-stopped \\',
      '  -v /var/run/docker.sock:/var/run/docker.sock \\',
      '  -v abu-data:/var/lib/abu \\',
      '  -e ABU_TASK_RUNTIME=runsc \\',
      `  ${mirror.registry}/abu-server:latest`,
      'docker logs abu',
    ].join('\n'),
  };
}

/** The mirror whose `latest.json` answers first; null when none is configured or none answers in time. */
export async function pickDownloadMirror(
  fetchLatest: (url: string, signal: AbortSignal) => Promise<Response>,
  mirrors: { cn: DownloadMirror | null; global: DownloadMirror | null } = DOWNLOAD_MIRRORS,
): Promise<DownloadMirror | null> {
  const candidates = [mirrors.cn, mirrors.global].filter((mirror): mirror is DownloadMirror => mirror !== null);
  if (candidates.length === 0) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LATEST_TIMEOUT_MS);
  const attempts = candidates.map(async (mirror) => {
    const response = await fetchLatest(`https://${mirror.domain}/latest.json`, controller.signal);
    if (!response.ok) throw new Error(`latest.json answered ${response.status}`);
    return mirror;
  });
  // The first mirror that answers wins; when every one fails or times out the page shows none.
  const [first] = await Promise.allSettled([Promise.any(attempts)]);
  clearTimeout(timer);
  controller.abort();
  return first.status === 'fulfilled' ? first.value : null;
}
