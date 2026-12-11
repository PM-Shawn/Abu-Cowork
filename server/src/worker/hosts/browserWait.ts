import type { FieldInput, ScreenContext } from '../../daemon/screencast';
import type { NodeBrowserPage } from './nodeBrowserPage';
import { isHighRiskUrl } from '../../../../abu-browser-shared/highRiskSites.mjs';
import { isVerificationUrl } from '../../../../abu-browser-shared/verificationSites.mjs';
import { PageChangedDuringObservation } from './nodeBrowserWorld';

/** How many times the page is read again while its top document keeps leaving. */
const INSPECTION_ATTEMPTS = 20;

interface PageSignals { password: boolean; oneTimeCode: boolean; resources: string[] }

export function browserWaitReason(url: string, signals: PageSignals) {
  if (isHighRiskUrl(url)) return 'payment';
  if (signals.oneTimeCode || signals.resources.some(isVerificationUrl)) return 'verification';
  return signals.password ? 'login' : null;
}

function documentSignals(): PageSignals {
  const roots: (Document | ShadowRoot)[] = [document];
  const signals: PageSignals = { password: false, oneTimeCode: false, resources: [] };
  for (const root of roots) {
    for (const element of root.querySelectorAll('*')) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
      if (element instanceof HTMLInputElement) {
        signals.password ||= element.type === 'password' && element.checkVisibility({ checkVisibilityCSS: true }) &&
          element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0;
        signals.oneTimeCode ||= element.matches('[autocomplete~="one-time-code" i]');
      }
      if (element instanceof HTMLIFrameElement || element instanceof HTMLScriptElement) signals.resources.push(element.src);
    }
  }
  return signals;
}

/**
 * The sign-in, verification or payment the page shows. An embedded document that leaves while it is read is passed
 * over: the one that replaces it has not loaded yet. A top document that leaves makes the whole page read again.
 */
export async function inspectBrowserWait(page: NodeBrowserPage, observed?: readonly { url: string; frameId: string; origin: string | null }[]) {
  for (let attempt = 1; ; attempt++) {
    const matches = [];
    let topChanged = false;
    for (const frame of observed && attempt === 1 ? observed : await page.frames()) {
      if (!frame.origin) continue;
      const target = page.resolve(frame.frameId);
      const [inspected] = await Promise.allSettled([target.world.inspect(documentSignals)]);
      if (inspected.status === 'rejected') {
        if (!(inspected.reason instanceof PageChangedDuringObservation)) throw inspected.reason;
        if (frame.frameId !== 'f0') continue;
        if (attempt >= INSPECTION_ATTEMPTS) throw inspected.reason;
        topChanged = true;
        break;
      }
      const signals = inspected.value;
      signals.resources.push(frame.url);
      const kind = browserWaitReason(frame.url, signals);
      if (kind === 'payment') return { kind, target } as const;
      if (kind) matches.push({ kind, target } as const);
    }
    if (!topChanged) return matches.find(match => match.kind === 'verification') ?? matches[0] ?? null;
  }
}

/** Runs on the focused element in its own document: whether typed characters belong in it as text. */
function isTextField(element: Node): boolean {
  return element instanceof HTMLInputElement ? ['text', 'search', 'url', 'tel', 'password', 'email', 'number'].includes(element.type)
    : element instanceof HTMLTextAreaElement || (element instanceof HTMLElement && element.isContentEditable);
}

/**
 * Runs on the confirmed field in its own document, in one script. It writes only while that field still holds the
 * focus, through every shadow root around it; the text goes in at the caret and over the selection as typing puts
 * it, with the browser's own input events. Key events are dispatched at the field. False when the field is gone,
 * takes no text or lost the focus.
 */
function typeIntoField(element: Node, input: FieldInput): boolean {
  const textTypes = ['text', 'search', 'url', 'tel', 'password', 'email', 'number'];
  const focused = () => {
    if (!(element instanceof Element)) return false;
    let current: Element = element;
    let root = current.getRootNode();
    while (root instanceof ShadowRoot) {
      if (root.activeElement !== current) return false;
      current = root.host;
      root = current.getRootNode();
    }
    return root === element.ownerDocument && element.ownerDocument.activeElement === current && element.ownerDocument.hasFocus();
  };
  const editable = () => element instanceof Element && element.isConnected && element.checkVisibility() && focused() && (
    element instanceof HTMLInputElement ? textTypes.includes(element.type) && !element.disabled && !element.readOnly
      : element instanceof HTMLTextAreaElement ? !element.disabled && !element.readOnly
        : element instanceof HTMLElement && element.isContentEditable);
  if (!editable()) return false;
  const modifiers = input.modifiers ?? 0;
  const keys = { key: input.key, code: input.code ?? '', repeat: input.autoRepeat === true, bubbles: true, cancelable: true, composed: true,
    altKey: (modifiers & 1) !== 0, ctrlKey: (modifiers & 2) !== 0, metaKey: (modifiers & 4) !== 0, shiftKey: (modifiers & 8) !== 0 };
  if (input.type === 'keyUp') {
    element.dispatchEvent(new KeyboardEvent('keyup', keys));
    return true;
  }
  if (input.type === 'rawKeyDown' || input.type === 'keyDown') {
    if (!element.dispatchEvent(new KeyboardEvent('keydown', keys)) || input.type === 'rawKeyDown' || !input.text) return true;
  }
  if (input.type !== 'text' && (!element.dispatchEvent(new KeyboardEvent('keypress', keys)) || !input.text)) return true;
  // A key handler that moved the focus took the character elsewhere; nothing is written.
  if (!editable()) return true;
  const lineBreak = /^(\r\n|\r|\n)$/.test(input.text);
  if (element instanceof HTMLInputElement && lineBreak) {
    // Enter in a single-line field submits its form as the browser's implicit submission does.
    const form = element.form;
    if (!form) return true;
    const controls = [...form.elements];
    const submitter = controls.find(control => (control instanceof HTMLButtonElement && control.type === 'submit')
      || (control instanceof HTMLInputElement && (control.type === 'submit' || control.type === 'image')));
    if (submitter instanceof HTMLButtonElement || submitter instanceof HTMLInputElement) {
      if (!submitter.disabled) submitter.click();
      return true;
    }
    const blocking = ['text', 'search', 'url', 'tel', 'email', 'password', 'date', 'month', 'week', 'time', 'datetime-local', 'number'];
    if (controls.filter(control => control instanceof HTMLInputElement && blocking.includes(control.type)).length <= 1) form.requestSubmit();
    return true;
  }
  const text = element instanceof HTMLInputElement ? input.text.replace(/[\r\n]/g, '') : input.text.replace(/\r\n?/g, '\n');
  if (!text) return true;
  const document = element.ownerDocument!;
  const written = lineBreak ? document.execCommand('insertLineBreak') : document.execCommand('insertText', false, text);
  if (!written) throw new Error('The browser did not write the text into the focused field');
  return true;
}

/**
 * The address shown and, when exactly one document holds the focus, its website and the element focused there. The
 * element is found through the browser's own view of the document, closed shadow roots included.
 */
export async function screenContext(page: NodeBrowserPage): Promise<ScreenContext> {
  const url = page.page.url();
  const focused = [];
  for (const frame of await page.frames()) {
    if (!frame.origin) continue;
    const { world } = page.resolve(frame.frameId);
    const node = await world.focusedNode();
    if (node !== null) focused.push({ origin: frame.origin, world, node });
  }
  const only = page.page.url() === url && focused.length === 1 ? focused[0] : undefined;
  if (!only) return { url, focusOrigin: null, field: null };
  const textField = async () => (await only.world.callOnNode(only.node, isTextField, null))?.value === true;
  return { url, focusOrigin: only.origin, field: {
    text: await textField(),
    async write(input) { return (await only.world.callOnNode(only.node, typeIntoField, input))?.value === true; },
    async holdsFocus() { return await only.world.focusedNode() === only.node && !await textField(); },
  } };
}
