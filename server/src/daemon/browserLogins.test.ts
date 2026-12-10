import { afterEach, beforeEach, expect, it } from 'vitest';
import { testStore } from '../testing/fixtures';
import { BrowserLogins, loginSite, registerBrowserLoginMethods } from './browserLogins';
import { MethodRouter, type MethodContext } from '../link/session';

function cookie(domain: string, value: string) {
  return { name: 'session', domain, value, path: '/', expires: -1, secure: true, httpOnly: true, sameSite: 'Lax' as const };
}

const site = 'example.co.uk';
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

it('lists only login metadata and clears the selected site through the settings methods', async () => {
  const router = new MethodRouter();
  registerBrowserLoginMethods(router, logins);
  logins.beginTakeover(site, before)(state);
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

it('saves the site and changed identity-provider records under one encrypted login', () => {
  logins.beginTakeover(site, before)(state);
  expect(logins.list()).toEqual({ items: [{ site, updatedAt: fixture.clock() }] });
  expect(logins.load(site)?.state).toEqual(selected);
  const row = fixture.store.db.prepare('SELECT ciphertext FROM secrets').get()!;
  expect(Buffer.from(row.ciphertext as Uint8Array).includes(Buffer.from('signed-in'))).toBe(false);
});

it('marks only the applied login invalid and clears the mark on a new login', () => {
  logins.beginTakeover(site, before)(state);
  const original = logins.load(site)!;
  fixture.clock.advance(10);
  logins.invalidate(site, original.ref);
  expect(logins.list().items[0].invalidAt).toBe(fixture.clock());
  expect(logins.load(site)).toBeUndefined();
  logins.beginTakeover(site, before)(state);
  logins.invalidate(site, original.ref);
  expect(logins.list().items[0].invalidAt).toBeUndefined();
  expect(logins.load(site)?.state).toEqual(selected);
});

it('updates renewed credentials only while the saved version still exists', () => {
  logins.beginTakeover(site, before)(state);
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
  logins.beginTakeover(site, initial)(after);
  expect(logins.load(site)?.state).toEqual(after);
});

it('keeps the provider origin without copying an unrelated sibling host', () => {
  const unrelated = cookie('admin.identity.test', 'separate');
  const provider = cookie('auth.identity.test', 'prior');
  const providerOrigin = { origin: 'https://auth.identity.test', localStorage: [{ name: 'tenant', value: 'one' }] };
  const sibling = { ...providerOrigin, origin: 'https://admin.identity.test' };
  const start = { cookies: [unrelated, provider], origins: [providerOrigin, sibling] };
  const rotated = { ...provider, value: 'renewed' };
  logins.beginTakeover(site, start)({ cookies: [unrelated, rotated], origins: start.origins });
  expect(logins.load(site)?.state).toEqual({ cookies: [rotated], origins: [providerOrigin] });
});

it('preserves a concurrent renewal after another task finishes without changing storage', () => {
  logins.beginTakeover(site, before)(state);
  const applied = logins.load(site)!;
  logins.refresh(site, applied, state);
  const rotated = { ...state, cookies: [cookie('app.example.co.uk', 'renewed')] };
  logins.refresh(site, applied, rotated);
  expect(logins.load(site)?.state.cookies).toEqual(rotated.cookies);
});

it('honors deletion while a takeover is open', () => {
  logins.beginTakeover(site, before)(state);
  const complete = logins.beginTakeover(site, state);
  logins.delete(site);
  complete(state);
  expect(logins.load(site)).toBeUndefined();
});

it('withdraws all open captures when the first saved login is deleted', () => {
  const first = logins.beginTakeover(site, before);
  const second = logins.beginTakeover(site, before);
  first(state);
  logins.delete(site);
  first(state);
  second(state);
  expect(logins.list().items).toEqual([]);
});

it('retains storage on the visited provider host when a parent-domain cookie is removed', () => {
  const auth = { origin: 'https://auth.identity.test', localStorage: [{ name: 'id', value: 'kept' }] };
  const sibling = { ...auth, origin: 'https://admin.identity.test' };
  const initial = { cookies: [cookie('.identity.test', 'one-time')], origins: [auth, sibling] };
  logins.beginTakeover(site, initial)({ ...initial, cookies: [] }, [auth.origin]);
  expect(logins.load(site)?.state).toEqual({ cookies: [], origins: [auth] });
});

it('preserves independent cookie and origin renewals from concurrent tasks', () => {
  logins.beginTakeover(site, before)(state);
  const applied = logins.load(site)!;
  const cookies = [cookie('.identity.test', 'renewed'), state.cookies[2]];
  const origins = [{ origin: state.origins[1].origin, localStorage: [{ name: 'login', value: 'new' }] }];
  logins.refresh(site, applied, { ...applied.state, cookies });
  logins.refresh(site, applied, { ...applied.state, origins });
  expect(logins.load(site)?.state).toEqual({ cookies, origins });
});
