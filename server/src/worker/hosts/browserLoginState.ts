import type { BrowserContext } from 'playwright-core';
import type { DaemonChannel } from '../daemonChannel';

type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;

type NavigationHistory = { currentIndex: number; entries: Array<{ id: number; url: string }> };

export function createBrowserLoginHistory(read: () => Promise<NavigationHistory>) {
  const sites = new Map<number, { origin: string; site: string }>();

  async function entryAt(url: string, offset: number, changed = new Error('The browser navigation changed')) {
    const { entries, currentIndex } = await read();
    const current = entries[currentIndex];
    if (!current || new URL(current.url).href !== new URL(url).href) throw changed;
    return entries[currentIndex + offset];
  }

  async function destination(url: string, offset = 0, changed?: Error) {
    const entry = await entryAt(url, offset, changed);
    if (!entry) return;
    const remembered = sites.get(entry.id);
    return { entryId: entry.id, url: entry.url, site: remembered?.origin === new URL(entry.url).origin ? remembered.site : undefined };
  }

  return {
    destination,
    async remember(url: string, site: string): Promise<void> {
      const entry = await entryAt(url, 0);
      if (!entry) throw new Error('The browser navigation entry is unavailable');
      sites.set(entry.id, { origin: new URL(entry.url).origin, site });
    },
    async site(url: string): Promise<string | undefined> {
      return (await destination(url))?.site;
    },
  };
}

export function captureBrowserStorage(context: Pick<BrowserContext, 'storageState'>): Promise<StorageState> {
  return context.storageState({ indexedDB: true }).then(undefined, () => {
    throw new Error('The browser login state could not be captured');
  });
}

function mergeEntries<T>(current: T[], saved: T[], key: (entry: T) => string): T[] {
  return [...new Map([...current, ...saved].map(entry => [key(entry), entry])).values()];
}

export function createBrowserLoginState(context: Pick<BrowserContext, 'storageState' | 'setStorageState'>,
  daemon: Pick<DaemonChannel, 'request'>, stopped: () => boolean = () => false) {
  const visited = new Map<string, string>();
  const restored = new Set<string>();
  const refreshable = new Set<string>();

  return {
    async restore(url: string): Promise<string> {
      const origin = new URL(url).origin;
      const previous = visited.get(origin);
      if (previous) return previous;
      const { site, state } = await daemon.request('browser.login.load', { url: origin });
      if (state && !restored.has(site)) {
        const snapshot = await captureBrowserStorage(context);
        await context.setStorageState({
          cookies: mergeEntries(snapshot.cookies, state.cookies, cookie => JSON.stringify([
            cookie.name, cookie.domain, cookie.path, 'partitionKey' in cookie ? cookie.partitionKey : undefined,
          ])),
          origins: mergeEntries(snapshot.origins, state.origins, entry => entry.origin),
        }).then(undefined, () => { throw new Error('The saved browser login could not be restored'); });
        restored.add(site);
        refreshable.add(site);
      }
      visited.set(origin, site);
      return site;
    },
    async invalidate(site: string): Promise<void> {
      if (refreshable.delete(site)) await daemon.request('browser.login.invalidate', { site });
    },
    completed(site: string): void {
      restored.add(site);
      refreshable.add(site);
    },
    async refresh(): Promise<void> {
      if (!refreshable.size || stopped()) return;
      const state = await captureBrowserStorage(context);
      if (stopped()) return;
      await daemon.request('browser.login.refresh', { sites: [...refreshable], state });
    },
  };
}
