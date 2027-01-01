import { afterEach, beforeEach, expect, it } from 'vitest';
import { testStore } from '../testing/fixtures';
import { BrowserLogins, loginSite, registerBrowserLoginMethods } from './browserLogins';
import { MethodRouter, type MethodContext } from '../link/session';
import { methods } from '@abu/protocol';

function cookie(domain: string, value: string) {
  return { name: 'session', domain, value, path: '/', expires: -1, secure: true, httpOnly: true, sameSite: 'Lax' as const };
}

const site = 'example.co.uk';
const visited = ['https://app.example.co.uk', 'https://login.identity.test'];
const before = {
  cookies: [cookie('other.test', 'unrelated'), cookie('.identity.test', 'previous')],
  origins: [{ origin: 'https://other.test', localStorage: [{ name: 'a', value: 'unrelated' }] }],
};
const state = {
  cookies: [before.cookies[0], cookie('.identity.test', 'rotated'), cookie('app.example.co.uk', 'signed-in')],
  origins: [...before.origins, { origin: 'https://login.identity.test', localStorage: [{ name: 'login', value: 'signed-in' }] }],
};
const selected = { cookies: state.cookies.slice(1), origins: state.origins.slice(1) };

let fixture: ReturnType<typeof testStore>;
let logins: BrowserLogins;
beforeEach(() => { fixture = testStore(); logins = new BrowserLogins(fixture.store); });
afterEach(() => fixture.dispose());

it('saves and refreshes only the origins visited by the login tab', () => {
  const shop = 'https://shop.example';
  const origins = [shop, 'https://calendar.example', 'https://shop.example:8443'].map(origin => ({
    origin, localStorage: [{ name: 'display', value: 'week' }], indexedDB: [],
  }));
  const cookies = ['shop.example', 'calendar.example'].map(domain => cookie(domain, 'updated'));
  const saved = logins.beginTakeover('shop.example')({ origins, cookies }, [shop])!;
  const expected = { origins: [origins[0]], cookies: [cookies[0]] };
  expect(saved.state).toEqual(expected);
  logins.refresh('shop.example', saved, { origins, cookies });
  expect(logins.load('shop.example')?.state).toEqual(expected);
});

it('lists IPv6 alongside another login and deletes the bracketed hostname', () => {
  const ipv6 = loginSite('https://[2001:db8::16]/');
  for (const key of [ipv6, site]) logins.beginTakeover(key)(state, ['https://' + key]);
  const list = () => methods['browserLogins.list'].result.parse(logins.list()).items.map(item => item.site);
  expect(list()).toEqual(['[2001:db8::16]', site]);
  logins.delete(methods['browserLogins.delete'].params.parse({
    site: ipv6, clientRequestId: '00000000-0000-4000-8000-000000000016',
  }).site);
  expect(list()).toEqual([site]);
});

it('lists only login metadata and clears the selected site through the settings methods', async () => {
  const router = new MethodRouter();
  registerBrowserLoginMethods(router, logins);
  logins.beginTakeover(site)(state, visited);
  const context = { device: { type: 'desktop' } } as MethodContext;
  const list = router.get('browserLogins.list')!;
  expect(await list({}, context)).toEqual({ items: [{ site, updatedAt: fixture.clock() }] });
  expect(router.get('browserLogins.delete')!({ site, clientRequestId: '00000000-0000-4000-8000-000000000016' }, context)).toEqual({ ok: true });
  expect(logins.load(site)).toBeUndefined();
});

it('groups login by registrable domain, including private suffixes', () => {
  expect(loginSite('https://app.example.co.uk/login')).toBe(site);
  expect(loginSite('https://one.github.io')).toBe('one.github.io');
  expect(loginSite('https://two.github.io')).toBe('two.github.io');
});

it('keys logins by every host name the address standard parses, underscores and a final dot included', () => {
  expect(loginSite('http://my_nas:5000/login')).toBe('my_nas');
  expect(loginSite('http://ci.build_server.internal/')).toBe('build_server.internal');
  expect(loginSite('https://a_b.github.io/')).toBe('a_b.github.io');
  expect(loginSite('https://www.shop.example./')).toBe('shop.example.');
  expect(loginSite('https://shop.example/')).toBe('shop.example');
  const parse = (key: string) => methods['browserLogins.delete'].params.safeParse({ site: key, clientRequestId: '00000000-0000-4000-8000-000000000016' }).success;
  for (const key of ['my_nas', 'build_server.internal', 'a_b.github.io', 'shop.example.', '127.0.0.1', '[::1]']) expect(parse(key), key).toBe(true);
  for (const key of ['', '::1', 'EXAMPLE.com', 'shop.example:443', 'user@shop.example', 'shop.example/path', '0x7f.1']) expect(parse(key), key).toBe(false);
  for (const key of ['my_nas', 'shop.example.']) logins.beginTakeover(key)(state, ['https://' + key]);
  expect(methods['browserLogins.list'].result.parse(logins.list()).items.map(item => item.site)).toEqual(['my_nas', 'shop.example.']);
});

it('saves the visited site and identity provider under one encrypted login', () => {
  logins.beginTakeover(site)(state, visited);
  expect(logins.list()).toEqual({ items: [{ site, updatedAt: fixture.clock() }] });
  expect(logins.load(site)?.state).toEqual(selected);
  const row = fixture.store.db.prepare('SELECT ciphertext FROM secrets').get()!;
  expect(Buffer.from(row.ciphertext as Uint8Array).includes(Buffer.from('signed-in'))).toBe(false);
});

it('marks only the applied login invalid and clears the mark on a new login', () => {
  logins.beginTakeover(site)(state, visited);
  const original = logins.load(site)!;
  fixture.clock.advance(10);
  logins.invalidate(site, original.ref);
  expect(logins.list().items[0].invalidAt).toBe(fixture.clock());
  expect(logins.load(site)).toBeUndefined();
  logins.beginTakeover(site)(state, visited);
  logins.invalidate(site, original.ref);
  expect(logins.list().items[0].invalidAt).toBeUndefined();
  expect(logins.load(site)?.state).toEqual(selected);
});

it('updates renewed credentials only while the saved version still exists', () => {
  logins.beginTakeover(site)(state, visited);
  const applied = logins.load(site)!;
  const rotated = { ...state, cookies: [...state.cookies.slice(0, 2), cookie('app.example.co.uk', 'renewed')] };
  logins.refresh(site, applied, rotated);
  expect(logins.load(site)?.state).toEqual({ cookies: rotated.cookies.slice(1), origins: selected.origins });
  const renewed = logins.load(site)!;
  logins.delete(site);
  logins.refresh(site, renewed, state);
  expect(logins.list()).toEqual({ items: [] });
  expect(fixture.store.db.prepare('SELECT id FROM secrets').all()).toEqual([]);
});

it('keeps the companion cookie when only identity-provider storage changed', () => {
  const idp = 'https://auth.identity.test';
  const initial = {
    cookies: [cookie('.identity.test', 'provider')],
    origins: [{ origin: idp, localStorage: [{ name: 'session', value: 'previous' }] }],
  };
  const after = { ...initial, origins: [{ origin: idp, localStorage: [{ name: 'session', value: 'updated' }] }] };
  logins.beginTakeover(site)(after, [idp]);
  expect(logins.load(site)?.state).toEqual(after);
});

it('keeps the provider origin without copying an unrelated sibling host', () => {
  const unrelated = cookie('admin.identity.test', 'separate');
  const provider = cookie('auth.identity.test', 'prior');
  const providerOrigin = { origin: 'https://auth.identity.test', localStorage: [{ name: 'tenant', value: 'one' }] };
  const sibling = { ...providerOrigin, origin: 'https://admin.identity.test' };
  const start = { cookies: [unrelated, provider], origins: [providerOrigin, sibling] };
  const rotated = { ...provider, value: 'renewed' };
  logins.beginTakeover(site)({ cookies: [unrelated, rotated], origins: start.origins }, [providerOrigin.origin]);
  expect(logins.load(site)?.state).toEqual({ cookies: [rotated], origins: [providerOrigin] });
});

it('preserves a concurrent renewal after another task finishes without changing storage', () => {
  logins.beginTakeover(site)(state, visited);
  const applied = logins.load(site)!;
  logins.refresh(site, applied, state);
  const rotated = { ...state, cookies: [cookie('app.example.co.uk', 'renewed')] };
  logins.refresh(site, applied, rotated);
  expect(logins.load(site)?.state.cookies).toEqual(rotated.cookies);
});

it('honors deletion while a takeover is open', () => {
  logins.beginTakeover(site)(state, visited);
  const complete = logins.beginTakeover(site);
  logins.delete(site);
  complete(state, visited);
  expect(logins.load(site)).toBeUndefined();
});

it('names where the person signs in again: an address of the site the saved sign-in passed through', () => {
  expect(logins.signInUrl(site)).toBeUndefined();
  // The identity provider's address belongs to another site; the sign-in starts on the site's own page.
  const saved = logins.beginTakeover(site)(state, ['https://login.identity.test', 'https://app.example.co.uk'])!;
  expect(logins.signInUrl(site)).toBe('https://app.example.co.uk/');
  logins.invalidate(site, saved.ref);
  expect(logins.signInUrl(site)).toBe('https://app.example.co.uk/');
  expect(logins.signInUrl('identity.test')).toBeUndefined();
  // An entry whose sign-in passed through other sites only opens the site itself.
  logins.beginTakeover('shop.example')(state, ['https://login.identity.test']);
  expect(logins.signInUrl('shop.example')).toBe('https://shop.example/');
});

it('tells of an entry that left the list, and of no deletion that removed nothing', () => {
  const cleared: string[] = [];
  logins.onDeleted = cleared.push.bind(cleared);
  logins.delete(site);
  expect(cleared).toEqual([]);
  logins.beginTakeover(site)(state, visited);
  logins.delete(site);
  logins.delete(site);
  expect(cleared).toEqual([site]);
});

it('writes a takeover bound to the entry\'s version only while that version is the entry', () => {
  const first = logins.beginTakeover(site)(before, visited)!;
  const bound = logins.beginTakeover(site, true);
  const unbound = logins.beginTakeover(site);
  // Marking the sign-in as no longer accepted leaves the version as it is.
  logins.invalidate(site, first.ref);
  const other = logins.beginTakeover(site)(state, visited)!;
  expect(bound({ ...state, cookies: [] }, visited)).toBeUndefined();
  expect(logins.load(site)?.generation).toBe(other.generation);
  expect(logins.load(site)?.state).toEqual(selected);
  // A takeover of a task keeps writing to the entry it began on.
  expect(unbound({ ...state, cookies: [] }, visited)).toBeDefined();

  const current = logins.beginTakeover(site, true);
  logins.invalidate(site, logins.load(site)!.ref);
  expect(current(state, visited)?.state).toEqual(selected);
  expect(logins.list().items[0].invalidAt).toBeUndefined();
});

it('withdraws all open captures when the first saved login is deleted', () => {
  const first = logins.beginTakeover(site);
  const second = logins.beginTakeover(site);
  first(state, visited);
  logins.delete(site);
  first(state, visited);
  second(state, visited);
  expect(logins.list().items).toEqual([]);
});

it('retains storage on the visited provider host when a parent-domain cookie is removed', () => {
  const auth = { origin: 'https://auth.identity.test', localStorage: [{ name: 'id', value: 'kept' }] };
  const sibling = { ...auth, origin: 'https://admin.identity.test' };
  const initial = { cookies: [cookie('.identity.test', 'one-time')], origins: [auth, sibling] };
  logins.beginTakeover(site)({ ...initial, cookies: [] }, [auth.origin]);
  expect(logins.load(site)?.state).toEqual({ cookies: [], origins: [auth] });
});

it('preserves independent cookie and origin renewals from concurrent tasks', () => {
  logins.beginTakeover(site)(state, visited);
  const applied = logins.load(site)!;
  const cookies = [cookie('.identity.test', 'renewed'), state.cookies[2]];
  const origins = [{ origin: state.origins[1].origin, localStorage: [{ name: 'login', value: 'new' }] }];
  logins.refresh(site, applied, { ...applied.state, cookies });
  logins.refresh(site, applied, { ...applied.state, origins });
  expect(logins.load(site)?.state).toEqual({ cookies, origins });
});
