import { afterEach, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { RpcErrorCode } from '@abu/protocol';
import { Screencast } from '../../daemon/screencast';
import { testDir } from '../../testing/fixtures';
import { inspectBrowserWait, screenContext } from './browserWait';
import { createNodeBrowserPage } from './nodeBrowserPage';
import { PageChangedDuringObservation } from './nodeBrowserWorld';

let browser: Browser | undefined;
let dir: ReturnType<typeof testDir> | undefined;
afterEach(async () => { await browser?.close(); dir?.remove(); });

it('recognizes visible password fields and verification in a child document', async () => {
  dir = testDir();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, artifactsDir: dir.path });
  const page = await browser.newPage();
  const url = 'https://shop.example/order';
  const idp = 'https://identity.example/login';
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html',
    body: route.request().url() === url ? '<iframe src="' + idp + '"></iframe>' : '<input type=password hidden>' }));
  await page.goto(url);
  let sequence = 0;
  const resource = await createNodeBrowserPage({ page, context: page.context(), source: '', reserveReferences: () => ++sequence,
    assertActive() {}, notifyFailure(error) { throw error; } });
  try {
    expect(await inspectBrowserWait(resource)).toBeNull();
    const field = page.frameLocator('iframe').locator('input');
    await field.evaluate(input => input.removeAttribute('hidden'));
    const child = (await resource.frames()).find(frame => frame.url === idp)!;
    const target = resource.resolve(child.frameId);
    expect(await inspectBrowserWait(resource)).toMatchObject({ kind: 'login', target: { nativeId: target.nativeId, url: idp } });
    await field.focus();
    expect(await screenContext(resource)).toEqual({ url, focusOrigin: 'https://identity.example', field: expect.any(Object) });
    await field.evaluate(input => input.setAttribute('autocomplete', 'one-time-code'));
    expect(await inspectBrowserWait(resource)).toMatchObject({ kind: 'verification' });
    await page.frames().find(frame => frame.url() === idp)!.goto('https://billing.example/checkout');
    expect(await inspectBrowserWait(resource)).toMatchObject({ kind: 'payment', target: { url: 'https://billing.example/checkout' } });
  } finally { resource.dispose(); }
});

it('writes into the field the screen showed focused after the page moved the focus, and refuses once it is gone', async () => {
  dir = testDir();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, artifactsDir: dir.path });
  const page = await browser.newPage();
  const url = 'https://portal.example/';
  const embedded = 'https://portal.example/sign-in';
  const signIn = '<form><input id="user" maxlength="5"><button>Go</button></form><div id="notes" contenteditable></div>'
    + '<script>window.events = [];'
    + 'for (const id of ["user", "notes"]) document.getElementById(id).addEventListener("input", event => events.push(id + " " + event.inputType));'
    + 'notes.addEventListener("keydown", event => { if (event.key === "x") event.preventDefault(); });'
    + 'document.querySelector("form").addEventListener("submit", event => { event.preventDefault(); events.push("submit"); });</script>';
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html',
    body: route.request().url() === url ? '<input id="mine"><iframe src="' + embedded + '"></iframe>' : signIn }));
  await page.goto(url);
  let sequence = 0;
  const resource = await createNodeBrowserPage({ page, context: page.context(), source: '', reserveReferences: () => ++sequence,
    assertActive() {}, notifyFailure(error) { throw error; } });
  const frame = page.frames().find(candidate => candidate.url() === embedded)!;
  const events = () => frame.evaluate(() => (window as unknown as { events: string[] }).events);
  try {
    await frame.locator('#user').focus();
    const user = await screenContext(resource);
    expect(user).toMatchObject({ url, focusOrigin: 'https://portal.example' });
    await page.locator('#mine').focus();
    expect(await user.field!.write({ type: 'text', text: 'abcdefg' })).toBe(true);
    expect(await frame.locator('#user').inputValue()).toBe('abcde');
    expect(await page.locator('#mine').inputValue()).toBe('');
    expect(await user.field!.write({ type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r' })).toBe(true);
    expect(await events()).toEqual(['user insertText', 'submit']);

    await frame.locator('#notes').focus();
    const notes = await screenContext(resource);
    await page.locator('#mine').focus();
    expect(await notes.field!.write({ type: 'keyDown', key: 'h', code: 'KeyH', text: 'h' })).toBe(true);
    expect(await notes.field!.write({ type: 'keyDown', key: 'x', code: 'KeyX', text: 'x' })).toBe(true);
    expect(await notes.field!.write({ type: 'char', key: 'i', text: 'i' })).toBe(true);
    expect(await frame.locator('#notes').textContent()).toBe('hi');
    expect(await page.locator('#mine').inputValue()).toBe('');
    await frame.locator('#notes').evaluate(element => element.remove());
    expect(await notes.field!.write({ type: 'text', text: 'lost' })).toBe(false);
    await frame.goto('https://portal.example/next');
    expect(await user.field!.write({ type: 'text', text: 'lost' })).toBe(false);
    expect(await page.locator('#mine').inputValue()).toBe('');
  } finally { resource.dispose(); }
});

it('keeps showing the sign-in page while its embedded advert navigates every 60 ms', async () => {
  dir = testDir();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, artifactsDir: dir.path });
  const page = await browser.newPage();
  const url = 'https://shop.example/login';
  // 140 advert documents at one every 60 ms take more than 8 seconds.
  let adverts = 0;
  const enough = Promise.withResolvers<void>();
  await page.route('**/*', route => {
    const requested = route.request().url();
    if (requested !== url && ++adverts === 140) enough.resolve();
    return route.fulfill({ contentType: 'text/html', body: requested === url
      ? '<input type=password autofocus><iframe id=ad src="https://ads.example/slot?0" width=100 height=40></iframe>'
        + '<script>let n = 0; setInterval(() => { document.getElementById("ad").src = "https://ads.example/slot?" + ++n; }, 60);</script>'
      : '<p>advert</p>' });
  });
  await page.goto(url);
  let sequence = 0;
  const resource = await createNodeBrowserPage({ page, context: page.context(), source: '', reserveReferences: () => ++sequence,
    assertActive() {}, notifyFailure(error) { throw error; } });
  // The same wiring as the worker's takeover: every frame event of the page is a new document version.
  let version = 0;
  const changed = () => { version++; };
  page.on('framenavigated', changed);
  page.on('frameattached', changed);
  page.on('framedetached', changed);
  const cast = new Screencast(await page.context().newCDPSession(page), () => screenContext(resource), () => version,
    error => error instanceof PageChangedDuringObservation);
  const display = new AbortController();
  let typed = 0;
  const refusals: unknown[] = [];
  const inputs: Promise<void>[] = [];
  const serving = cast.serve(async bytes => {
    const header = JSON.parse(Buffer.from(bytes).subarray(0, Buffer.from(bytes).indexOf(10)).toString()) as { frameId: number };
    queueMicrotask(() => {
      inputs.push(cast.input({ kind: 'frameAck', frameId: header.frameId })
        .then(() => cast.input({ kind: 'text', frameId: header.frameId, text: 'a' }))
        .then(() => { typed++; }, (error: unknown) => { refusals.push(error); }));
    });
  }, display.signal);
  try {
    expect(await Promise.race([enough.promise.then(() => 'serving'), serving.then(() => 'ended', (error: Error) => 'ended: ' + error.message)]))
      .toBe('serving');
  } finally {
    display.abort();
    await Promise.allSettled([serving]);
    await Promise.all(inputs);
    resource.dispose();
  }
  await serving;
  expect(typed).toBeGreaterThan(0);
  // Input that arrives after the screen closed is refused as not displayed; the rest only for a moved focus.
  for (const error of refusals) {
    expect(error instanceof Error && ((error as { code?: number }).code === RpcErrorCode.focusChanged
      || error.message === 'The browser is not being displayed'), String(error)).toBe(true);
  }
  expect(await page.locator('input').inputValue()).toBe('a'.repeat(typed));
}, 60_000);
