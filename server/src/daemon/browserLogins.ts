import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { BrowserContext } from 'playwright-core';
import { getDomain } from 'tldts';
import type { Store } from '../store/store';
import type { MethodContext, MethodRouter } from '../link/session';
import { BrowserLoginSiteSchema, RpcErrorCode } from '@abu/protocol';
import { RpcFailure } from '../link/rpcFailure';

type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;
type Cookie = StorageState['cookies'][number] & { partitionKey?: string };
interface LoginVersion {
  origins: string[];
  family: string;
  generation: string;
  state: StorageState;
}
interface AppliedLogin extends LoginVersion { ref: string }

/** The registrable domain of a WHATWG host name; a final dot stays, because the browser keeps such a host apart. */
function siteOfHost(hostname: string): string {
  const domain = getDomain(hostname, { allowPrivateDomains: true });
  if (!domain) return hostname;
  return hostname.endsWith('.') && !domain.endsWith('.') ? domain + '.' : domain;
}

export function loginSite(url: string): string {
  const parsed = new URL(url);
  if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('Browser login requires a website');
  return BrowserLoginSiteSchema.parse(siteOfHost(parsed.hostname));
}

function cookieKey(cookie: Cookie): string {
  return JSON.stringify([cookie.domain, cookie.path, cookie.name, cookie.partitionKey]);
}

function cookieHost(cookie: Cookie): string {
  return cookie.domain.replace(/^\./, '').toLowerCase();
}

function changes<T>(before: T[], after: T[], key: (item: T) => string) {
  const previous = new Map(before.map(item => [key(item), item]));
  const next = new Map(after.map(item => [key(item), item]));
  return Array.from(new Set([...previous.keys(), ...next.keys()])).flatMap(id => {
    const old = previous.get(id);
    const value = next.get(id);
    return isDeepStrictEqual(old, value) ? [] : [{ id, old, value }];
  });
}

function renewRecords<T>(previous: T[], current: T[], renewed: T[], key: (item: T) => string) {
  const result = new Map(current.map(item => [key(item), item]));
  for (const { id, value } of changes(previous, renewed, key)) {
    if (value === undefined) result.delete(id);
    else result.set(id, value);
  }
  return [...result.values()];
}

const originKey = (entry: StorageState['origins'][number]) => entry.origin;

export function registerBrowserLoginMethods(router: MethodRouter, logins: BrowserLogins): void {
  function requireDesktop({ device }: MethodContext) {
    if (device.type !== 'desktop') throw new RpcFailure(RpcErrorCode.invalidRequest, 'Browser login settings require a paired desktop');
  }
  router.register('browserLogins.list', (_params, context) => {
    requireDesktop(context);
    return logins.list();
  });
  router.register('browserLogins.delete', ({ site }, context) => {
    requireDesktop(context);
    logins.delete(site);
    return { ok: true };
  });
}

function scopedState(state: StorageState, origins: string[]): StorageState {
  const hosts = origins.map(origin => new URL(origin).hostname);
  return {
    cookies: state.cookies.filter((cookie: Cookie) =>
      (!cookie.partitionKey || origins.some(origin => {
        const url = new URL(origin);
        return cookie.partitionKey === url.protocol + '//' + siteOfHost(url.hostname);
      })) && hosts.some(host => host === cookieHost(cookie) ||
        (cookie.domain.startsWith('.') && host.endsWith(cookie.domain) && siteOfHost(host) === siteOfHost(cookieHost(cookie))))),
    origins: state.origins.filter(entry => origins.includes(entry.origin)),
  };
}

export class BrowserLogins {
  private readonly store: Store;
  private readonly captures = new Map<string, Set<symbol>>();
  /** Told of each entry that left the list; a deletion that found no entry tells nothing. */
  onDeleted?: (site: string) => void;

  constructor(store: Store) {
    this.store = store;
  }

  list() {
    const rows = this.store.db.prepare('SELECT site, updated_at, invalid_at FROM browser_logins ORDER BY site').all();
    return { items: rows.map(row => ({
      site: String(row.site), updatedAt: Number(row.updated_at),
      ...(row.invalid_at === null ? {} : { invalidAt: Number(row.invalid_at) }),
    })) };
  }

  private read(site: string): (AppliedLogin & { invalid: boolean }) | undefined {
    const row = this.store.db.prepare('SELECT state_ref, invalid_at FROM browser_logins WHERE site = ?').get(site);
    if (!row) return;
    const ref = String(row.state_ref);
    const version = JSON.parse(Buffer.from(this.store.secrets.get(ref)).toString('utf8')) as LoginVersion;
    return { ...version, ref, invalid: row.invalid_at !== null };
  }

  load(site: string): AppliedLogin | undefined {
    const row = this.read(site);
    return row?.invalid ? undefined : row;
  }

  /**
   * Where the person signs in again to a site of the list, valid or not: the first address of that site the saved
   * sign-in passed through, else the site's own address. Undefined for a site the list does not hold.
   */
  signInUrl(site: string): string | undefined {
    const saved = this.read(site);
    if (!saved) return;
    return (saved.origins.find(origin => loginSite(origin) === site) ?? 'https://' + site) + '/';
  }

  /**
   * Settle once with the final snapshot, or without one when the takeover is cancelled. A takeover `bound` to the
   * entry's version writes only while the entry still holds the sign-in it held when the takeover began: one that
   * another takeover saved meanwhile is left as it is.
   */
  beginTakeover(site: string, bound = false) {
    BrowserLoginSiteSchema.parse(site);
    const begun = this.read(site);
    const family = begun?.family;
    const group = this.captures.get(site) ?? new Set<symbol>();
    const token = Symbol();
    this.captures.set(site, group.add(token));
    return (after?: StorageState, visitedOrigins: readonly string[] = []): AppliedLogin | undefined => {
      if (!group.has(token)) return;
      const login = after && this.store.transaction(() => {
        const current = this.read(site);
        if (family !== undefined && current?.family !== family) return;
        if (bound && current?.generation !== begun?.generation) return;
        const origins = [...new Set(visitedOrigins)];
        const version = { family: current?.family ?? randomUUID(), generation: randomUUID(),
          origins, state: scopedState(after, origins) };
        const ref = this.replace(site, current?.ref, version);
        return { ...version, ref };
      });
      group.delete(token);
      if (!group.size) this.captures.delete(site);
      return login;
    };
  }

  private replace(site: string, oldRef: string | undefined, version: LoginVersion): string {
    const ref = this.store.secrets.put('browser-login:' + site, Buffer.from(JSON.stringify(version)));
    this.store.db.prepare(`INSERT INTO browser_logins (site, state_ref, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(site) DO UPDATE SET state_ref = excluded.state_ref, updated_at = excluded.updated_at, invalid_at = NULL`)
      .run(site, ref, this.store.now());
    if (oldRef) this.store.secrets.delete(oldRef);
    return ref;
  }

  invalidate(site: string, ref: string): void {
    this.store.db.prepare('UPDATE browser_logins SET invalid_at = ? WHERE site = ? AND state_ref = ? AND invalid_at IS NULL')
      .run(this.store.now(), site, ref);
  }

  /** A finishing task may renew the login it used while that version is still current. */
  refresh(site: string, applied: AppliedLogin, state: StorageState): void {
    this.store.transaction(() => {
      const saved = this.load(site);
      if (saved?.generation !== applied.generation) return;
      const renewed = scopedState(state, saved.origins);
      if (isDeepStrictEqual(renewed, applied.state)) return;
      const combined = {
        cookies: renewRecords(applied.state.cookies, saved.state.cookies, renewed.cookies, cookieKey),
        origins: renewRecords(applied.state.origins, saved.state.origins, renewed.origins, originKey),
      };
      this.replace(site, saved.ref, { family: saved.family, generation: saved.generation, origins: saved.origins, state: combined });
    });
  }

  delete(site: string): void {
    const removed = this.store.transaction(() => {
      const row = this.store.db.prepare('DELETE FROM browser_logins WHERE site = ? RETURNING state_ref').get(site);
      if (row) this.store.secrets.delete(String(row.state_ref));
      return row !== undefined;
    });
    this.captures.get(site)?.clear();
    this.captures.delete(site);
    if (removed) this.onDeleted?.(site);
  }
}
