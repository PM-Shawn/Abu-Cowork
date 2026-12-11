import { afterEach, expect, it } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright-core';
import { RpcErrorCode } from '@abu/protocol';
import { Screencast } from '../../daemon/screencast';
import { testDir } from '../../testing/fixtures';
import { inspectBrowserWait, screenContext } from './browserWait';
import { createNodeBrowserPage, type NodeBrowserPage } from './nodeBrowserPage';
import { PageChangedDuringObservation } from './nodeBrowserWorld';

let browser: Browser | undefined;
let dir: ReturnType<typeof testDir> | undefined;
afterEach(async () => { await browser?.close(); browser = undefined; dir?.remove(); dir = undefined; });

/** A page at `url` whose every request is answered with `body`, in a browser that writes dates and times as en-US does. */
async function open(url: string, body: string) {
  dir = testDir();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, artifactsDir: dir.path });
  const page = await (await browser.newContext({ locale: 'en-US' })).newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body }));
  await page.goto(url);
  let sequence = 0;
  const resource = await createNodeBrowserPage({ page, context: page.context(), source: '', reserveReferences: () => ++sequence,
    assertActive() {}, notifyFailure(error) { throw error; } });
  return { page, resource };
}

/** Writes `text` into the field the page has focused now, one key press per character. */
async function typeInto(resource: NodeBrowserPage, text: string) {
  const { field } = await screenContext(resource);
  const written: boolean[] = [];
  for (const character of text) {
    written.push(await field!.write({ type: 'keyDown', key: character, code: '', text: character }));
    written.push(await field!.write({ type: 'keyUp', key: character, code: '', text: '' }));
  }
  return written;
}

/**
 * The screen of a page, as the desktop shows it: a frame is confirmed only when the test asks, so input aims at one
 * frame. The page repaints itself, so Chromium keeps sending frames.
 */
async function screenOf(page: Page, resource: NodeBrowserPage) {
  const cast = new Screencast(await page.context().newCDPSession(page), () => screenContext(resource), () => 0,
    error => error instanceof PageChangedDuringObservation, () => resource.navigating(), () => () => {});
  const delivered: { frameId: number; url: string }[] = [];
  let arrived = Promise.withResolvers<void>();
  const display = new AbortController();
  const serving = cast.serve(async bytes => {
    const header = Buffer.from(bytes).subarray(0, Buffer.from(bytes).indexOf(10)).toString();
    delivered.push(JSON.parse(header) as { frameId: number; url: string });
    arrived.resolve();
  }, display.signal);
  let frameId = 0;
  let step = 0;
  return {
    /** Confirms the first frame read after this call: the address carries a mark set now, after the page's focus moved. */
    async confirm() {
      const mark = '#step' + ++step;
      await page.evaluate(hash => { history.replaceState(null, '', hash); }, mark);
      for (;;) {
        while (!delivered.length) {
          arrived = Promise.withResolvers<void>();
          await arrived.promise;
        }
        const frame = delivered.shift()!;
        await cast.input({ kind: 'frameAck', frameId: frame.frameId });
        if (frame.url.endsWith(mark)) {
          frameId = frame.frameId;
          return;
        }
      }
    },
    /** Presses and releases the key that types `character` on the confirmed frame. */
    async press(character: string, key = character, code = /^\d$/.test(character) ? 'Digit' + character : 'Key' + character.toUpperCase()) {
      await cast.input({ kind: 'key', frameId, type: 'keyDown', key, code, text: character });
      await cast.input({ kind: 'key', frameId, type: 'keyUp', key, code });
    },
    /** Presses and releases a key that types nothing. */
    async key(key: string, windowsVirtualKeyCode: number) {
      await cast.input({ kind: 'key', frameId, type: 'rawKeyDown', key, code: key, windowsVirtualKeyCode });
      await cast.input({ kind: 'key', frameId, type: 'keyUp', key, code: key, windowsVirtualKeyCode });
    },
    async close() {
      display.abort();
      await serving;
    },
  };
}

const CLOCK = '<p id="clock"></p><script>setInterval(() => { clock.textContent = String(performance.now()); }, 30);</script>';

it('recognizes visible password fields and verification in a child document', async () => {
  const url = 'https://shop.example/order';
  const idp = 'https://identity.example/login';
  dir = testDir();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, artifactsDir: dir.path });
  const page = await browser.newPage();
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
    // A payment page is the action's concern (browserPolicy); the page asks the person for no sign-in there.
    await page.frames().find(frame => frame.url() === idp)!.goto('https://billing.example/checkout');
    expect(await inspectBrowserWait(resource)).toBeNull();
  } finally { resource.dispose(); }
});

it('writes into the field the screen showed focused only while it holds the focus, and refuses once it is gone', async () => {
  const url = 'https://portal.example/';
  const embedded = 'https://portal.example/sign-in';
  const signIn = '<form><input id="user" maxlength="5"><button>Go</button></form><div id="notes" contenteditable></div>'
    + '<script>window.events = [];'
    + 'for (const id of ["user", "notes"]) document.getElementById(id).addEventListener("input", event => events.push(id + " " + event.inputType));'
    + 'notes.addEventListener("keydown", event => { if (event.key === "x") event.preventDefault(); });'
    + 'document.querySelector("form").addEventListener("submit", event => { event.preventDefault(); events.push("submit"); });</script>';
  dir = testDir();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, artifactsDir: dir.path });
  const page = await browser.newPage();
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
    expect(user).toMatchObject({ url, focusOrigin: 'https://portal.example', field: expect.any(Object) });
    // The page moved the focus after the frame was confirmed: nothing is written anywhere.
    await page.locator('#mine').focus();
    expect(await user.field!.write({ type: 'text', text: 'abcdefg' })).toBe(false);
    expect(await frame.locator('#user').inputValue()).toBe('');
    expect(await page.locator('#mine').inputValue()).toBe('');
    await frame.locator('#user').focus();
    expect(await user.field!.write({ type: 'text', text: 'abcdefg' })).toBe(true);
    expect(await frame.locator('#user').inputValue()).toBe('abcde');
    expect(await user.field!.write({ type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r' })).toBe(true);
    expect(await events()).toEqual(['user insertText', 'submit']);

    await frame.locator('#notes').focus();
    const notes = await screenContext(resource);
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

it('writes into a field inside a closed shadow root and one inside an open shadow root', async () => {
  const { page, resource } = await open('https://shadow.example/', `<x-closed></x-closed><x-open></x-open><script>
    window.closedInput = document.createElement('input');
    document.querySelector('x-closed').attachShadow({ mode: 'closed' }).append(window.closedInput);
    window.openInput = document.createElement('input');
    document.querySelector('x-open').attachShadow({ mode: 'open' }).append(window.openInput);
  </script>`);
  type Inputs = { closedInput: HTMLInputElement; openInput: HTMLInputElement };
  try {
    for (const name of ['openInput', 'closedInput'] as const) {
      await page.evaluate(field => (window as unknown as Inputs)[field].focus(), name);
      expect(await screenContext(resource)).toMatchObject({ focusOrigin: 'https://shadow.example', field: expect.any(Object) });
      expect(await typeInto(resource, 'abc'), name).toEqual(Array(6).fill(true));
      expect(await page.evaluate(field => (window as unknown as Inputs)[field].value, name)).toBe('abc');
    }
  } finally { resource.dispose(); }
});

it('types at the caret and over the selection in every kind of text field', async () => {
  const fields = [
    { id: 'text', html: '<input id="text" value="ab@x.com">', character: 'Z', value: 'ab@x.com' },
    { id: 'email', html: '<input id="email" type="email" value="ab@x.com">', character: 'Z', value: 'ab@x.com' },
    { id: 'number', html: '<input id="number" type="number" value="25">', character: '7', value: '25' },
    { id: 'password', html: '<input id="password" type="password" value="secret">', character: 'Z', value: 'secret' },
    { id: 'area', html: '<textarea id="area">notes</textarea>', character: 'Z', value: 'notes' },
    { id: 'editable', html: '<div id="editable" contenteditable>notes</div>', character: 'Z', value: 'notes' },
  ];
  const { page, resource } = await open('https://caret.example/', fields.map(field => field.html).join('')
    + '<script>window.inputTypes = []; document.addEventListener("input", event => inputTypes.push(event.inputType));</script>');
  const value = (id: string) => page.locator('#' + id).evaluate(element =>
    element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element.value : element.textContent);
  try {
    for (const field of fields) {
      await page.locator('#' + field.id).focus();
      await page.keyboard.press('Home');
      expect(await typeInto(resource, field.character)).toEqual([true, true]);
      expect(await value(field.id), field.id).toBe(field.character + field.value);
      await page.locator('#' + field.id).selectText();
      expect(await typeInto(resource, field.character)).toEqual([true, true]);
      expect(await value(field.id), field.id).toBe(field.character);
    }
    expect(await page.evaluate(() => (window as unknown as { inputTypes: string[] }).inputTypes))
      .toEqual(Array(fields.length * 2).fill('insertText'));
  } finally { resource.dispose(); }
});

it('writes text as the keyboard does where the page or the field refuses it, and at the end of an editable region with no caret', async () => {
  const { page, resource } = await open('https://field.example/', `
    <input id="blocked"><input id="number" type="number"><input id="full" maxlength="3" value="abc">
    <div id="norange" contenteditable="true">text</div><input id="mover"><input id="other">
    <script>
      window.inputTypes = [];
      document.addEventListener('beforeinput', event => { if (event.isTrusted) inputTypes.push(event.target.id + ' ' + event.inputType); }, true);
      blocked.addEventListener('beforeinput', event => event.preventDefault());
      mover.addEventListener('beforeinput', () => other.focus());
    </script>`);
  const write = async (id: string, text: string) => {
    await page.locator('#' + id).focus();
    const { field } = await screenContext(resource);
    return field!.write({ type: 'keyDown', key: text, code: '', text });
  };
  const value = (id: string) => page.locator('#' + id).evaluate(element =>
    element instanceof HTMLInputElement ? element.value : element.textContent);
  try {
    expect(await write('blocked', 'a')).toBe(true);
    expect(await value('blocked')).toBe('');
    expect(await write('number', 'a')).toBe(true);
    expect(await value('number')).toBe('');
    expect(await write('number', '7')).toBe(true);
    expect(await value('number')).toBe('7');
    expect(await write('full', 'd')).toBe(true);
    expect(await value('full')).toBe('abc');
    await page.locator('#norange').focus();
    await page.evaluate(() => { getSelection()!.removeAllRanges(); });
    const { field } = await screenContext(resource);
    expect(await field!.write({ type: 'keyDown', key: 'a', code: 'KeyA', text: 'a' })).toBe(true);
    expect(await value('norange')).toBe('texta');
    // A page that moves the focus while the character goes in sends it on, as with a keyboard.
    expect(await write('mover', 'a')).toBe(true);
    expect([await value('mover'), await value('other')]).toEqual(['', 'a']);
    // Every character reached the page as the browser's own trusted input.
    expect(await page.evaluate(() => (window as unknown as { inputTypes: string[] }).inputTypes))
      .toEqual(['blocked insertText', 'number insertText', 'number insertText', 'full insertText', 'norange insertText', 'mover insertText']);
  } finally { resource.dispose(); }
});

it('types into the controlled inputs of a React page', async () => {
  const bundle = await build({ bundle: true, write: false, format: 'iife', define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: process.cwd(), loader: 'js', contents: `
      import React, { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      function Form() {
        const [user, setUser] = useState('');
        const [code, setCode] = useState('');
        const [changes, setChanges] = useState(0);
        return React.createElement('form', null,
          React.createElement('input', { id: 'user', value: user, onChange: event => { setUser(event.target.value); setChanges(count => count + 1); } }),
          React.createElement('input', { id: 'code', type: 'password', value: code, onChange: event => setCode(event.target.value.toUpperCase()) }),
          React.createElement('output', { id: 'state' }, JSON.stringify({ user, code, changes })));
      }
      createRoot(document.getElementById('root')).render(React.createElement(Form));
    ` } });
  const { page, resource } = await open('https://react.example/',
    '<div id="root"></div><script>' + bundle.outputFiles[0].text.replaceAll('</script>', '<\\/script>') + '</script>');
  try {
    await page.locator('#user').focus();
    expect(await typeInto(resource, 'shawn')).toEqual(Array(10).fill(true));
    await page.locator('#code').focus();
    expect(await (await screenContext(resource)).field!.write({ type: 'text', text: 'abc123' })).toBe(true);
    expect(JSON.parse((await page.locator('#state').textContent())!)).toEqual({ user: 'shawn', code: 'ABC123', changes: 5 });
    expect(await page.locator('#user').inputValue()).toBe('shawn');
  } finally { resource.dispose(); }
});

it('presses keys on the control the confirmed frame showed focused, and on the page when nothing is focused', async () => {
  const { page, resource } = await open('https://keys.example/', CLOCK + '<input type="checkbox" id="agree">'
    + '<button id="go" onclick="window.clicked = true">Go</button><select id="pick"><option>apple<option>banana</select>'
    + '<input type="date" id="date"><input type="month" id="month"><input type="week" id="week"><input type="time" id="time">'
    + '<input type="datetime-local" id="datetime"><input id="note">'
    + '<script>window.pageKeys = []; document.addEventListener("keydown", event => pageKeys.push(event.target.localName + " " + event.key));</script>');
  const screen = await screenOf(page, resource);
  const pageKeys = () => page.evaluate(() => (window as unknown as { pageKeys: string[] }).pageKeys);
  try {
    await page.locator('#agree').focus();
    await screen.confirm();
    await screen.press(' ', ' ', 'Space');
    expect(await page.locator('#agree').isChecked()).toBe(true);

    await page.locator('#go').focus();
    await screen.confirm();
    await screen.press('\r', 'Enter', 'Enter');
    expect(await page.evaluate(() => (window as unknown as { clicked?: boolean }).clicked)).toBe(true);

    await page.locator('#pick').focus();
    await screen.confirm();
    await screen.press('b');
    expect(await page.locator('#pick').inputValue()).toBe('banana');

    // The arrow key moves on from the month name and from a year, which takes up to six digits.
    for (const [id, typed, value] of [['date', '12112026', '2026-12-11'], ['month', '12>2026', '2026-12'], ['week', '502026', '2026-W50'],
      ['time', '0930a', '09:30'], ['datetime', '12112026>0930a', '2026-12-11T09:30']]) {
      await page.locator('#' + id).focus();
      await screen.confirm();
      for (const character of typed) {
        if (character === '>') await screen.key('ArrowRight', 39);
        else await screen.press(character);
      }
      expect(await page.locator('#' + id).inputValue(), id).toBe(value);
    }

    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await screen.confirm();
    await screen.press('j');
    expect((await pageKeys()).at(-1)).toBe('body j');

    // The page moves the focus to a text field after the frame that showed the checkbox focused was confirmed.
    await page.locator('#agree').focus();
    await screen.confirm();
    await page.locator('#note').focus();
    const keys = (await pageKeys()).length;
    await expect(screen.press('a')).rejects.toMatchObject({ code: RpcErrorCode.focusChanged });
    expect(await page.locator('#note').inputValue()).toBe('');
    expect(await page.locator('#agree').isChecked()).toBe(true);
    expect(await pageKeys()).toHaveLength(keys);
  } finally {
    await screen.close();
    resource.dispose();
  }
}, 60_000);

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
    error => error instanceof PageChangedDuringObservation, () => resource.navigating(), () => () => {});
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

/**
 * The screen of `page` with the takeover's wiring: every frame event of the page is a new document version, and the
 * page reports when its top document navigates. The desktop confirms every frame it is shown.
 */
async function watchedScreen(page: Page, resource: NodeBrowserPage) {
  let version = 0;
  const changed = () => { version++; };
  page.on('framenavigated', changed);
  page.on('frameattached', changed);
  page.on('framedetached', changed);
  const cast = new Screencast(await page.context().newCDPSession(page), () => screenContext(resource), () => version,
    error => error instanceof PageChangedDuringObservation, () => resource.navigating(), () => () => {});
  const shown: { at: number; url: string; version: number }[] = [];
  const display = new AbortController();
  const serving = cast.serve(async bytes => {
    const header = JSON.parse(Buffer.from(bytes).subarray(0, Buffer.from(bytes).indexOf(10)).toString()) as { frameId: number; url: string };
    shown.push({ at: performance.now(), url: header.url, version });
    queueMicrotask(() => { void cast.input({ kind: 'frameAck', frameId: header.frameId }); });
  }, display.signal);
  const outcome = serving.then(() => 'ended', (error: Error) => 'ended: ' + error.message);
  return { shown, version: () => version, outcome, async close() { display.abort(); expect(await outcome).toBe('ended'); } };
}

it.each([
  ['a caret blinking in the focused password field', ''],
  ['no focused field and a spinner shown on submit', 'document.activeElement.blur(); document.body.insertAdjacentHTML("beforeend", '
    + '"<style>@keyframes s { to { transform: rotate(360deg) } }</style><p style=\\"animation: s 1s linear infinite; width: 20px\\">|</p>");'],
])('keeps the screen of a sign-in form submitted to a server that answers after 14 s, with %s, and shows the page it opens', async (_name, onSubmit) => {
  dir = testDir();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, artifactsDir: dir.path });
  const page = await browser.newPage();
  await page.route('**/*', async route => {
    if (route.request().url().includes('/session')) {
      await delay(14_000);
      await route.fulfill({ contentType: 'text/html', body: '<title>Welcome</title><p>signed in</p>' });
    } else await route.fulfill({ contentType: 'text/html', body: '<title>Sign in</title><form action="/session"><input type="password" name="p" autofocus><button>Sign in</button></form>' });
  });
  await page.goto('https://slow.example/login');
  let sequence = 0;
  const resource = await createNodeBrowserPage({ page, context: page.context(), source: '', reserveReferences: () => ++sequence,
    assertActive() {}, notifyFailure(error) { throw error; } });
  const screen = await watchedScreen(page, resource);
  try {
    await expect.poll(() => screen.shown.length).toBeGreaterThan(0);
    const submittedAt = performance.now();
    await page.evaluate(script => { document.querySelector('form')!.submit(); new Function(script)(); }, onSubmit);
    const opened = 'https://slow.example/session?p=';
    expect(await Promise.race([screen.outcome, expect.poll(() => screen.shown.some(frame => frame.url === opened), { timeout: 25_000 }).toBe(true)
      .then(() => 'shown')])).toBe('shown');
    expect(screen.shown.find(frame => frame.url === opened)!.at - submittedAt).toBeGreaterThan(14_000);
  } finally {
    await screen.close();
    resource.dispose();
  }
}, 60_000);

it('shows within 20 s the picture of a page that changes once while hidden frames come and go for 400 ms, and then holds still', async () => {
  const { page, resource } = await open('https://calm.example/', '<title>Account</title><p id="state">loading</p>');
  const screen = await watchedScreen(page, resource);
  try {
    await expect.poll(() => screen.shown.length).toBeGreaterThan(0);
    await page.evaluate(() => {
      document.getElementById('state')!.textContent = 'ready';
      document.body.style.background = 'yellow';
      const end = performance.now() + 400;
      const turn = () => {
        const frame = document.createElement('iframe');
        frame.hidden = true;
        document.body.append(frame);
        setTimeout(() => frame.remove(), 2);
        if (performance.now() < end) setTimeout(turn, 4);
      };
      turn();
    });
    const changes = Promise.withResolvers<number>();
    let last = -1;
    const still = setInterval(() => { if (screen.version() === last) changes.resolve(last); last = screen.version(); }, 500);
    const final = await changes.promise.finally(() => clearInterval(still));
    expect(final).toBeGreaterThan(10);
    // A frame read after the page held still, which shows it as it is now.
    expect(await Promise.race([screen.outcome, expect.poll(() => screen.shown.some(frame => frame.version === final), { timeout: 20_000 }).toBe(true)
      .then(() => 'shown')])).toBe('shown');
  } finally {
    await screen.close();
    resource.dispose();
  }
}, 60_000);
