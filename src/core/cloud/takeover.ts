import type { BrowserTakeoverInput } from './connection';

export type TakeoverWaitingFor = 'login' | 'verification' | 'payment';

export interface CloudTakeoverWindowState {
  open: boolean;
  conversationId: string | null;
  /** 「重新登录」: the window shows a cloud browser on this site of the saved logins, outside any conversation. */
  site?: string;
}

let takeoverState: CloudTakeoverWindowState = { open: false, conversationId: null };
const takeoverListeners = new Set<() => void>();

function notifyTakeoverListeners(): void {
  for (const listener of takeoverListeners) listener();
}

export function subscribeCloudTakeover(listener: () => void): () => void {
  takeoverListeners.add(listener);
  return () => takeoverListeners.delete(listener);
}

export function getCloudTakeoverState(): CloudTakeoverWindowState {
  return takeoverState;
}

/** Opens the in-window cloud browser takeover dialog for a paused cloud conversation. */
export function openCloudTakeover(conversationId: string): void {
  if (!conversationId) throw new Error('A cloud takeover needs a conversation');
  if (takeoverState.open && takeoverState.conversationId === conversationId) return;
  takeoverState = { open: true, conversationId };
  notifyTakeoverListeners();
}

/** Opens the same dialog on a site of the saved logins whose sign-in the person enters again. */
export function openCloudRelogin(site: string): void {
  if (!site) throw new Error('A cloud sign-in needs a site');
  if (takeoverState.open && takeoverState.site === site) return;
  takeoverState = { open: true, conversationId: null, site };
  notifyTakeoverListeners();
}

/** Closes the cloud browser takeover dialog. */
export function closeCloudTakeover(): void {
  if (!takeoverState.open) return;
  takeoverState = { open: false, conversationId: null };
  notifyTakeoverListeners();
}

export function isTakeoverWaitingFor(waitingFor: string | null | undefined): waitingFor is TakeoverWaitingFor {
  return waitingFor === 'login' || waitingFor === 'verification' || waitingFor === 'payment';
}

/** Returns only the origin of a frame URL (never path, query, or fragment). */
export function originOfUrl(url: string): string {
  const parsed = new URL(url);
  return parsed.origin === 'null' ? '' : parsed.origin;
}

export interface ScreenRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

/** Maps a pointer coordinate on the displayed image box into remote webpage coordinates. */
export function scaleTakeoverPoint(
  clientX: number,
  clientY: number,
  rect: ScreenRect,
  viewport: ViewportSize,
): { x: number; y: number } | null {
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
  if (rect.width <= 0 || rect.height <= 0 || viewport.width <= 0 || viewport.height <= 0) return null;
  const rawX = (clientX - rect.left) * (viewport.width / rect.width);
  const rawY = (clientY - rect.top) * (viewport.height / rect.height);
  return {
    x: Math.min(Math.max(rawX, 0), viewport.width),
    y: Math.min(Math.max(rawY, 0), viewport.height),
  };
}

export type MouseButtonName = 'none' | 'left' | 'middle' | 'right' | 'back' | 'forward';

export function mouseButtonFromDom(button: number): MouseButtonName {
  switch (button) {
    case 0: return 'left';
    case 1: return 'middle';
    case 2: return 'right';
    case 3: return 'back';
    case 4: return 'forward';
    default: return 'none';
  }
}

export interface ModifierKeys {
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

/** CDP modifier bitmask: Alt=1, Control=2, Meta=4, Shift=8. */
export function modifiersFromEvent(event: ModifierKeys): number {
  return (event.altKey ? 1 : 0)
    | (event.ctrlKey ? 2 : 0)
    | (event.metaKey ? 4 : 0)
    | (event.shiftKey ? 8 : 0);
}

export function isPasteShortcut(event: ModifierKeys & { key: string }): boolean {
  return (event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'v';
}

export interface KeyEventLike extends ModifierKeys {
  key: string;
  code: string;
  keyCode: number;
  repeat: boolean;
}

/** Converts a non-composing DOM keyboard event into a `browser.takeover.input` key payload. */
export function buildKeyTakeoverInput(
  frameId: number,
  type: 'keyDown' | 'keyUp',
  event: KeyEventLike,
): BrowserTakeoverInput | null {
  if (!event.key) return null;
  const modifiers = modifiersFromEvent(event);
  let text: string | undefined;
  if (type === 'keyDown') {
    if ((modifiers & 7) === 0 && Array.from(event.key).length === 1) {
      text = event.key;
    } else if (event.key === 'Enter') {
      text = '\r';
    }
  }
  return {
    kind: 'key',
    frameId,
    type,
    key: event.key,
    ...(event.code ? { code: event.code } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(Number.isInteger(event.keyCode) && event.keyCode > 0 ? { windowsVirtualKeyCode: event.keyCode } : {}),
    ...(type === 'keyDown' && event.repeat ? { autoRepeat: true } : {}),
    ...(modifiers > 0 ? { modifiers } : {}),
  };
}
