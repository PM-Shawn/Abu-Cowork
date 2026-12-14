import { bindScreenDocument, type FieldInput, type ScreenContext } from '../../daemon/screencast';
import type { NodeBrowserPage } from './nodeBrowserPage';
import { isVerificationUrl } from '../../../../abu-browser-shared/verificationSites.mjs';
import { PageChangedDuringObservation, type createNodeBrowserWorld, type DescribedNode, type InspectionTrees } from './nodeBrowserWorld';

/** How many times the page is read again while its top document keeps leaving. */
const INSPECTION_ATTEMPTS = 20;

export function browserWaitChecks(action: string, payload: Record<string, unknown>, toolName: string) {
  const click = action === 'click' || (action === 'download' && payload.action === 'click');
  return {
    before: click || ['fill', 'select', 'keyboard', 'upload_file'].includes(action) || toolName === 'abu-browser__batch',
    after: click || action === 'navigate' || action === 'keyboard',
  };
}

interface PageSignals { password: boolean; oneTimeCode: boolean; resources: string[] }

export function browserWaitReason(signals: PageSignals) {
  if (signals.oneTimeCode || signals.resources.some(isVerificationUrl)) return 'verification';
  return signals.password ? 'login' : null;
}

/**
 * The elements of a document's tree that can show a sign-in or a verification, through open and closed shadow roots
 * (the browser's own shadow roots of its controls hold none). `fields`: the `<input>` elements whose attributes can
 * make a password field or a one-time code field. `resources`: the addresses of its `<iframe>` and `<script>` elements.
 */
export function signalElements(document: DescribedNode): { fields: number[]; resources: string[] } {
  const fields: number[] = [];
  const resources: string[] = [];
  const pending = [document];
  for (let node = pending.pop(); node; node = pending.pop()) {
    const attributes = new Map<string, string>();
    const list = node.attributes ?? [];
    for (let index = 0; index + 1 < list.length; index += 2) attributes.set(list[index].toLowerCase(), list[index + 1]);
    const html = !node.isSVG;
    if (html && node.localName === 'input' && (attributes.get('type')?.toLowerCase() === 'password'
      || attributes.get('autocomplete')?.toLowerCase().includes('one-time-code'))) fields.push(node.backendNodeId);
    const source = attributes.get('src');
    if (html && (node.localName === 'iframe' || node.localName === 'script') && source !== undefined) {
      resources.push(document.baseURL && URL.canParse(source, document.baseURL) ? new URL(source, document.baseURL).href : source);
    }
    for (const child of node.children ?? []) pending.push(child);
    for (const root of node.shadowRoots ?? []) {
      if (root.shadowRootType !== 'user-agent') pending.push(root);
    }
  }
  return { fields, resources };
}

/** Runs on a field `signalElements` chose, in its own document: whether it is a visible password field or a one-time code field. */
function fieldSignals(element: Node): Omit<PageSignals, 'resources'> {
  if (!(element instanceof HTMLInputElement)) return { password: false, oneTimeCode: false };
  const box = element.getBoundingClientRect();
  return {
    password: element.type === 'password' && element.checkVisibility({ checkVisibilityCSS: true }) && box.width > 0 && box.height > 0,
    oneTimeCode: element.isConnected && element.matches('[autocomplete~="one-time-code" i]'),
  };
}

/** The sign-in and verification signals of the document of `world`, read through closed shadow roots as well. */
async function documentSignals(world: Pick<ReturnType<typeof createNodeBrowserWorld>, 'inspectTree'>,
  openingTrees: InspectionTrees): Promise<PageSignals> {
  const { document, read } = await world.inspectTree(tree => signalElements(tree).fields, fieldSignals, openingTrees);
  return { password: read.some(field => field.password), oneTimeCode: read.some(field => field.oneTimeCode),
    resources: signalElements(document).resources };
}

/**
 * The sign-in or verification the page shows. Every document of the page is read at once, so a browser that answers
 * slowly reads the page in the time one document takes. An embedded document that leaves while it is read is passed
 * over: the one that replaces it has not loaded yet. A top document that leaves makes the whole page read again.
 */
export async function inspectBrowserWait(page: NodeBrowserPage, observed?: readonly { url: string; frameId: string; origin: string | null }[]) {
  for (let attempt = 1; ; attempt++) {
    const matches = [];
    let topChanged = false;
    let listed = attempt === 1 ? observed : undefined;
    if (!listed) {
      const [scan] = await Promise.allSettled([page.frames('inspection')]);
      if (scan.status === 'rejected') {
        if (scan.reason instanceof PageChangedDuringObservation && attempt < INSPECTION_ATTEMPTS && !page.dialogOpen()) continue;
        throw scan.reason;
      }
      listed = scan.value;
    }
    const frames = listed.filter(frame => frame.origin);
    const targets = frames.map(frame => page.resolve(frame.frameId));
    const openingTrees: InspectionTrees = new Map();
    const results = await Promise.allSettled(targets.map(target => documentSignals(target.world, openingTrees)));
    for (const [index, inspected] of results.entries()) {
      const frame = frames[index];
      if (inspected.status === 'rejected') {
        if (!(inspected.reason instanceof PageChangedDuringObservation)) throw inspected.reason;
        if (frame.frameId !== 'f0') continue;
        if (attempt >= INSPECTION_ATTEMPTS) throw inspected.reason;
        topChanged = true;
        break;
      }
      const signals = inspected.value;
      signals.resources.push(frame.url);
      const kind = browserWaitReason(signals);
      if (kind) matches.push({ kind, target: targets[index] } as const);
    }
    if (!topChanged) return matches.find(match => match.kind === 'verification') ?? matches[0] ?? null;
  }
}

/** Runs on the focused element in its own document: whether typed characters belong in it as text. */
function isTextField(element: Node): boolean {
  return element instanceof HTMLInputElement ? ['text', 'search', 'url', 'tel', 'password', 'email', 'number'].includes(element.type)
    : element instanceof HTMLTextAreaElement || (element instanceof HTMLElement && element.isContentEditable);
}

/** What `typeIntoField` leaves to the browser: text it inserts as typed input, which the guard it set admits. */
interface PendingText { insert: string }

/**
 * Runs on the confirmed field in its own document, in one script, while that field still holds the focus through
 * every shadow root around it. Key events are dispatched at the field; a line break goes in, or submits the form, at
 * once. Other text is returned for the browser to insert as typed input (`Input.insertText`), which puts it at the
 * caret and over the selection and lets the page refuse it, as a keyboard does. A guard on the document admits that
 * input only while the field still holds the focus. False when the field is gone, takes no text or lost the focus.
 */
function typeIntoField(element: Node, input: FieldInput): boolean | PendingText {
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
  // An editable region with no caret in it gets the text at its end.
  if (!(element instanceof HTMLInputElement) && !(element instanceof HTMLTextAreaElement)) {
    const selection = document.getSelection()!;
    if (!selection.rangeCount || !element.contains(selection.getRangeAt(0).commonAncestorContainer)) {
      const range = document.createRange();
      range.selectNodeContents(element);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
  }
  if (lineBreak) {
    if (!document.execCommand('insertLineBreak')) throw new Error('The browser did not write the line break into the focused field');
    return true;
  }
  type Typing = { reached: boolean; refused: boolean; remove(): void };
  const scope = globalThis as unknown as { __abuTyping?: Typing };
  scope.__abuTyping?.remove();
  const guard = (event: InputEvent) => {
    if (!event.isTrusted || event.inputType !== 'insertText') return;
    typing.remove();
    typing.reached = true;
    if (!editable()) {
      typing.refused = true;
      event.preventDefault();
    }
  };
  const view = document.defaultView!;
  const typing: Typing = { reached: false, refused: false, remove() { view.removeEventListener('beforeinput', guard, true); } };
  view.addEventListener('beforeinput', guard, true);
  scope.__abuTyping = typing;
  return { insert: text };
}

/**
 * Runs in the field's document after the browser inserted the text: false when the text never reached the document
 * (the focus had left its widget, which then writes nothing) or the guard refused it.
 */
function typedIntoField(): boolean {
  const scope = globalThis as unknown as { __abuTyping?: { reached: boolean; refused: boolean; remove(): void } };
  const typing = scope.__abuTyping;
  if (!typing) throw new Error('The field has no typing in progress');
  typing.remove();
  scope.__abuTyping = undefined;
  return typing.reached && !typing.refused;
}

/**
 * The address shown and, when exactly one document holds the focus, its website and the element focused there. The
 * element is found through the browser's own view of the document, closed shadow roots included.
 */
export async function screenContext(page: NodeBrowserPage): Promise<ScreenContext> {
  const url = page.page.url();
  // While a dialog is open or the top document is still opening another, the browser answers no command that reaches
  // the page; the screen shows it with no field to type into.
  if (page.dialogOpen() || page.opening() !== undefined) {
    return bindScreenDocument({ url, focusOrigin: null, field: null }, () => false);
  }
  const webFrames = (await page.frames()).filter((frame): frame is typeof frame & { origin: string } => frame.origin !== null);
  const topLoaderId = page.currentTopLoaderId();
  const focused = (await Promise.all(webFrames.map(async frame => {
    const record = page.resolve(frame.frameId);
    const target = await record.world.focusTarget(isTextField);
    return target && 'node' in target && target.text !== undefined
      ? { origin: frame.origin, record, world: record.world, node: target.node, text: target.text } : null;
  }))).filter(entry => entry !== null);
  const sameTop = () => topLoaderId !== undefined && !page.dialogOpen() && page.hasTopDocument(topLoaderId);
  const only = page.page.url() === url && sameTop() && focused.length === 1 ? focused[0] : undefined;
  if (!only) return bindScreenDocument({ url, focusOrigin: null, field: null }, sameTop);
  const sameFocused = () => sameTop() && page.hasFrameDocument(only.record.nativeId, only.record.loaderId);
  return bindScreenDocument({ url, focusOrigin: only.origin, field: {
    text: only.text,
    async write(input) {
      if (!sameFocused()) return false;
      const typed = await only.world.callOnNode(only.node, typeIntoField, input);
      if (!typed || !sameFocused()) return false;
      if (typeof typed.value === 'boolean') return typed.value;
      if (!await only.world.insertText(typed.value.insert)) return false;
      const admitted = await only.world.callOnNode(only.node, typedIntoField, null);
      // The field's document can leave with the text it took, as a field whose input opens another page does.
      return admitted === null || admitted.value;
    },
    async holdsFocus() {
      if (!sameFocused()) return false;
      const [target] = await Promise.allSettled([only.world.focusTarget(isTextField)]);
      if (target.status === 'rejected') {
        if (target.reason instanceof PageChangedDuringObservation) return false;
        throw target.reason;
      }
      return sameFocused() && !!target.value && 'node' in target.value && target.value.node === only.node && target.value.text === false;
    },
  } }, sameFocused);
}
