import { expect, it, vi } from 'vitest';
import type { DaemonChannel } from '../daemonChannel';
import { createBrowserLoginHistory, createBrowserLoginState } from './browserLoginState';

it('uses the selected history entry for back, forward, and independent cross-site navigation', async () => {
  const entries = [
    { id: 1, url: 'https://work.example/app' },
    { id: 2, url: 'https://other.example/app' },
    { id: 3, url: 'https://identity.example/sign-in' },
    { id: 4, url: 'https://identity.example/sign-in' },
  ];
  let currentIndex = 0;
  const history = createBrowserLoginHistory(async () => ({ currentIndex, entries }));
  await history.remember(entries[0].url, 'work.example');
  currentIndex = 1;
  await history.remember(entries[1].url, 'other.example');

  currentIndex = 0;
  await expect(history.site(entries[0].url)).resolves.toBe('work.example');
  currentIndex = 1;
  await expect(history.site(entries[1].url)).resolves.toBe('other.example');

  currentIndex = 2;
  await history.remember(entries[2].url, 'work.example');
  await expect(history.site(entries[2].url)).resolves.toBe('work.example');
  currentIndex = 3;
  await expect(history.site(entries[3].url)).resolves.toBeUndefined();
});

it('rejects a handoff for a document whose history entry changed', async () => {
  const history = createBrowserLoginHistory(async () => ({ currentIndex: 0, entries: [{ id: 1, url: 'https://other.example/' }] }));
  await expect(history.site('https://work.example/')).rejects.toThrow('The browser navigation changed');
});

it('keeps the selected history site when back redirects to an identity provider', async () => {
  const entries = [{ id: 1, url: 'https://work.example/app' }, { id: 2, url: 'https://other.example/' }];
  let currentIndex = 0;
  const history = createBrowserLoginHistory(async () => ({ currentIndex, entries }));
  await history.remember(entries[0].url, 'work.example');
  currentIndex = 1;

  const destination = await history.destination(entries[1].url, -1);
  expect(destination).toEqual({ entryId: entries[0].id, url: entries[0].url, site: 'work.example' });
  currentIndex = 0;
  entries[0].url = 'https://identity.example/sign-in';
  await expect(history.site(entries[0].url)).resolves.toBeUndefined();
  await history.remember(entries[0].url, destination!.site!);
  await expect(history.site(entries[0].url)).resolves.toBe('work.example');
});

it('applies a login once, invalidates it when rejected and refreshes a completed login', async () => {
  const account = { origin: 'https://identity.example', localStorage: [{ name: 'session', value: 'login' }] };
  const other = { origin: 'https://other.example', localStorage: [{ name: 'theme', value: 'dark' }] };
  const saved = { cookies: [], origins: [account] };
  const current = { cookies: [], origins: [other] };
  const storageState = vi.fn(async () => current);
  const setStorageState = vi.fn(async () => {});
  const request = vi.fn(async (method: string) => method === 'browser.login.load'
    ? { site: 'work.example', state: saved } : { ok: true });
  const logins = createBrowserLoginState({ storageState, setStorageState }, { request: request as DaemonChannel['request'] });

  const site = await logins.restore('https://work.example/app');
  expect(site).toBe('work.example');
  await logins.restore('https://app.work.example/');
  expect(setStorageState).toHaveBeenCalledExactlyOnceWith({ cookies: [], origins: [other, account] });
  await logins.invalidate(site);
  await logins.refresh();
  expect(request).toHaveBeenCalledWith('browser.login.invalidate', { site });
  expect(request.mock.calls.some(([method]) => method === 'browser.login.refresh')).toBe(false);

  logins.completed(site);
  await logins.refresh();
  expect(request).toHaveBeenCalledWith('browser.login.refresh', { sites: [site], state: current });
  expect(storageState).toHaveBeenCalledWith({ indexedDB: true });
});

it('skips refreshing browser logins when the run stops before or during storage capture', async () => {
  let stopped = false;
  let stopDuringCapture = false;
  const saved = { cookies: [], origins: [{ origin: 'https://work.example', localStorage: [{ name: 'sid', value: 'v1' }] }] };
  const storageState = vi.fn(async () => {
    if (stopDuringCapture) stopped = true;
    return saved;
  });
  const setStorageState = vi.fn(async () => {});
  const request = vi.fn(async (method: string) => method === 'browser.login.load'
    ? { site: 'work.example', state: saved } : { ok: true });
  const logins = createBrowserLoginState(
    { storageState, setStorageState },
    { request: request as DaemonChannel['request'] },
    () => stopped,
  );

  await logins.restore('https://work.example/');
  storageState.mockClear();
  request.mockClear();

  stopDuringCapture = true;
  await logins.refresh();
  expect(storageState).toHaveBeenCalledOnce();
  expect(request).not.toHaveBeenCalled();

  storageState.mockClear();
  await logins.refresh();
  expect(storageState).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});
