import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { testStore } from '../testing/fixtures';
import { BrowserLogins, loginSite } from './browserLogins';

it('restores a login completed on two origins in a new Chromium context', async () => {
  const fixture = testStore();
  const logins = new BrowserLogins(fixture.store);
  const http = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (request.url === '/signin') response.setHeader('Set-Cookie', 'session=fixture; HttpOnly; SameSite=Lax; Path=/');
    response.end(request.headers.cookie === 'session=fixture' ? 'Signed in' : 'Sign in');
  });
  try {
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const { port } = http.address() as AddressInfo;
    const app = 'http://app.localhost:' + port;
    const idp = 'http://127.0.0.1:' + port;
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      artifactsDir: fixture.dir.path,
    });
    try {
      const first = await browser.newContext();
      const page = await first.newPage();
      await page.goto(app);
      const site = loginSite(app);
      const complete = logins.beginTakeover(site, await first.storageState({ indexedDB: true }));
      await page.goto(idp + '/signin');
      await page.goto(app + '/signin');
      await page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open('session', 1);
          request.onupgradeneeded = () => request.result.createObjectStore('tokens');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const tx = db.transaction('tokens', 'readwrite');
        tx.objectStore('tokens').put('fixture', 'id');
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      });
      complete(await first.storageState({ indexedDB: true }));
      await first.close();
      const next = await browser.newContext({ storageState: logins.load(site)!.state });
      const restored = await next.newPage();
      for (const url of [app, idp]) {
        await restored.goto(url);
        expect(await restored.locator('body').innerText()).toBe('Signed in');
      }
      const exported = await next.storageState({ indexedDB: true });
      expect(exported.origins.find(row => row.origin === app)).toMatchObject({
        indexedDB: [{ name: 'session', stores: [{ name: 'tokens', records: [{ key: 'id', value: 'fixture' }] }] }],
      });
    } finally {
      await browser.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()));
    fixture.dispose();
  }
});
