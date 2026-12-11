import type { FieldInput, ScreenContext } from '../../daemon/screencast';
import type { NodeBrowserPage } from './nodeBrowserPage';
import { isHighRiskUrl } from '../../../../abu-browser-shared/highRiskSites.mjs';
import { isVerificationUrl } from '../../../../abu-browser-shared/verificationSites.mjs';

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

export async function inspectBrowserWait(page: NodeBrowserPage, observed?: readonly { url: string; frameId: string; origin: string | null }[]) {
  const matches = [];
  for (const frame of observed ?? await page.frames()) {
    if (!frame.origin) continue;
    const target = page.resolve(frame.frameId);
    const signals = await target.world.inspect(documentSignals);
    signals.resources.push(frame.url);
    const kind = browserWaitReason(frame.url, signals);
    if (kind === 'payment') return { kind, target } as const;
    if (kind) matches.push({ kind, target } as const);
  }
  return matches.find(match => match.kind === 'verification') ?? matches[0] ?? null;
}

function focusedElement(): Element | null {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return document.hasFocus() && active !== null && !active.matches('iframe,frame') ? active : null;
}

/**
 * Runs on the confirmed field in its own document. Key events, the text and the input events are dispatched at
 * `element` and the text is written into it, so a focus the page moves meanwhile receives nothing. False when the
 * node is gone or takes no text.
 */
function typeIntoField(element: Node, input: FieldInput): boolean {
  const textTypes = ['text', 'search', 'url', 'tel', 'password', 'email', 'number'];
  const editable = () => element instanceof Element && element.isConnected && element.checkVisibility() && (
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
  const inputType = lineBreak ? 'insertLineBreak' : 'insertText';
  const data = lineBreak ? null : text;
  if (!element.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, composed: true, inputType, data })) || !editable()) return true;
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    const selectable = element instanceof HTMLTextAreaElement || ['text', 'search', 'url', 'tel', 'password'].includes(element.type);
    const start = selectable ? element.selectionStart ?? element.value.length : element.value.length;
    const end = selectable ? element.selectionEnd ?? start : start;
    // A field with maxlength keeps the characters that fit, as typing does.
    let fitted = '';
    for (const character of text) {
      if (element.maxLength >= 0 && element.value.length - (end - start) + fitted.length + character.length > element.maxLength) break;
      fitted += character;
    }
    if (selectable) element.setRangeText(fitted, start, end, 'end');
    else element.value += fitted;
  } else if (element instanceof HTMLElement) {
    const document = element.ownerDocument;
    const selection = document.getSelection();
    const current = selection && selection.rangeCount ? selection.getRangeAt(0) : null;
    const inside = current !== null && element.contains(current.commonAncestorContainer);
    const range = inside ? current : document.createRange();
    if (!inside) {
      range.selectNodeContents(element);
      range.collapse(false);
    }
    range.deleteContents();
    const written = lineBreak ? document.createElement('br') : document.createTextNode(text);
    range.insertNode(written);
    range.setStartAfter(written);
    range.collapse(true);
    if (inside && selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
  }
  element.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType, data }));
  return true;
}

/** The address shown and, when exactly one document holds the focus, its website and the element focused there. */
export async function screenContext(page: NodeBrowserPage): Promise<ScreenContext> {
  const url = page.page.url();
  const focused = [];
  for (const frame of await page.frames()) {
    if (!frame.origin) continue;
    const { world } = page.resolve(frame.frameId);
    const node = await world.inspectNode(focusedElement);
    if (node !== null) focused.push({ origin: frame.origin, world, node });
  }
  const only = page.page.url() === url && focused.length === 1 ? focused[0] : undefined;
  return { url, focusOrigin: only?.origin ?? null,
    field: only ? { async write(input) { return (await only.world.callOnNode(only.node, typeIntoField, input))?.value === true; } } : null };
}
