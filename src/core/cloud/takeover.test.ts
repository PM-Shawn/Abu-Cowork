import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildKeyTakeoverInput,
  closeCloudTakeover,
  getCloudTakeoverState,
  isPasteShortcut,
  isTakeoverWaitingFor,
  modifiersFromEvent,
  mouseButtonFromDom,
  openCloudRelogin,
  openCloudTakeover,
  originOfUrl,
  scaleTakeoverPoint,
  subscribeCloudTakeover,
} from './takeover';

describe('core/cloud/takeover', () => {
  afterEach(() => {
    closeCloudTakeover();
  });

  it('tracks open and close state and notifies subscribers', () => {
    const listener = vi.fn();
    const unsub = subscribeCloudTakeover(listener);
    expect(getCloudTakeoverState()).toEqual({ open: false, conversationId: null });

    expect(() => openCloudTakeover('')).toThrow(/conversation/);
    expect(listener).not.toHaveBeenCalled();

    openCloudTakeover('conv-1');
    expect(getCloudTakeoverState()).toEqual({ open: true, conversationId: 'conv-1' });
    expect(listener).toHaveBeenCalledTimes(1);

    // Opening the window that is already open changes nothing.
    const state = getCloudTakeoverState();
    openCloudTakeover('conv-1');
    expect(getCloudTakeoverState()).toBe(state);
    expect(listener).toHaveBeenCalledTimes(1);

    closeCloudTakeover();
    expect(getCloudTakeoverState()).toEqual({ open: false, conversationId: null });
    expect(listener).toHaveBeenCalledTimes(2);

    closeCloudTakeover();
    expect(listener).toHaveBeenCalledTimes(2);
    unsub();
  });

  it('opens the window on a saved site for 「重新登录」, outside any conversation', () => {
    const listener = vi.fn();
    const unsub = subscribeCloudTakeover(listener);
    expect(() => openCloudRelogin('')).toThrow(/site/);
    expect(listener).not.toHaveBeenCalled();

    openCloudRelogin('bank.example');
    expect(getCloudTakeoverState()).toEqual({ open: true, conversationId: null, site: 'bank.example' });
    const state = getCloudTakeoverState();
    openCloudRelogin('bank.example');
    expect(getCloudTakeoverState()).toBe(state);
    expect(listener).toHaveBeenCalledTimes(1);

    // A conversation's takeover replaces it, and leaves no site behind.
    openCloudTakeover('conv-1');
    expect(getCloudTakeoverState()).toEqual({ open: true, conversationId: 'conv-1' });
    openCloudRelogin('bank.example');
    closeCloudTakeover();
    expect(getCloudTakeoverState()).toEqual({ open: false, conversationId: null });
    expect(getCloudTakeoverState().site).toBeUndefined();
    unsub();
  });

  it('recognizes takeover waitingFor states', () => {
    expect(isTakeoverWaitingFor('login')).toBe(true);
    expect(isTakeoverWaitingFor('verification')).toBe(true);
    expect(isTakeoverWaitingFor('payment')).toBe(true);
    expect(isTakeoverWaitingFor('approval')).toBe(false);
    expect(isTakeoverWaitingFor('question')).toBe(false);
    expect(isTakeoverWaitingFor('localStep')).toBe(false);
    expect(isTakeoverWaitingFor('outcome')).toBe(false);
    expect(isTakeoverWaitingFor(undefined)).toBe(false);
    expect(isTakeoverWaitingFor(null)).toBe(false);
  });

  it('extracts only the origin from URLs', () => {
    expect(originOfUrl('https://shop.example:8443/checkout?token=secret#step2')).toBe('https://shop.example:8443');
    expect(originOfUrl('about:blank')).toBe('');
  });

  it('scales and clamps pointer coordinates for 0.5x and 2x views', () => {
    expect(scaleTakeoverPoint(150, 110, { left: 100, top: 50, width: 400, height: 300 }, { width: 800, height: 600 }))
      .toEqual({ x: 100, y: 120 });
    expect(scaleTakeoverPoint(210, 260, { left: 10, top: 20, width: 1600, height: 1200 }, { width: 800, height: 600 }))
      .toEqual({ x: 100, y: 120 });
    expect(scaleTakeoverPoint(-10, 9999, { left: 0, top: 0, width: 400, height: 300 }, { width: 800, height: 600 }))
      .toEqual({ x: 0, y: 600 });
    expect(scaleTakeoverPoint(10, 10, { left: 0, top: 0, width: 0, height: 300 }, { width: 800, height: 600 }))
      .toBeNull();
  });

  it('maps DOM mouse buttons, modifiers, paste shortcuts, and keyboard events', () => {
    expect(mouseButtonFromDom(0)).toBe('left');
    expect(mouseButtonFromDom(1)).toBe('middle');
    expect(mouseButtonFromDom(2)).toBe('right');
    expect(mouseButtonFromDom(3)).toBe('back');
    expect(mouseButtonFromDom(4)).toBe('forward');
    expect(mouseButtonFromDom(9)).toBe('none');

    expect(modifiersFromEvent({ altKey: true, ctrlKey: false, metaKey: true, shiftKey: true })).toBe(1 | 4 | 8);
    expect(isPasteShortcut({ key: 'v', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe(true);
    expect(isPasteShortcut({ key: 'V', metaKey: false, ctrlKey: true, altKey: false, shiftKey: true })).toBe(true);
    expect(isPasteShortcut({ key: 'v', metaKey: false, ctrlKey: true, altKey: true, shiftKey: false })).toBe(false);

    expect(buildKeyTakeoverInput(2, 'keyDown', {
      key: 'a', code: 'KeyA', keyCode: 65, repeat: false, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false,
    })).toEqual({
      kind: 'key', frameId: 2, type: 'keyDown', key: 'a', code: 'KeyA', text: 'a', windowsVirtualKeyCode: 65,
    });
    expect(buildKeyTakeoverInput(2, 'keyDown', {
      key: 'Enter', code: 'Enter', keyCode: 13, repeat: true, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false,
    })).toEqual({
      kind: 'key', frameId: 2, type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13, autoRepeat: true,
    });
    expect(buildKeyTakeoverInput(2, 'keyUp', {
      key: 'a', code: 'KeyA', keyCode: 65, repeat: false, altKey: false, ctrlKey: false, metaKey: false, shiftKey: true,
    })).toEqual({
      kind: 'key', frameId: 2, type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 8,
    });
    expect(buildKeyTakeoverInput(2, 'keyDown', {
      key: '', code: '', keyCode: 0, repeat: false, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false,
    })).toBeNull();
  });
});
