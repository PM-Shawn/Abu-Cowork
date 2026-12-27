'use strict';

const { setTimeout: delay } = require('node:timers/promises');

// Lets the desktop compositor present a frame without the window.
const CAPTURE_PROTECTION_SETTLE_MS = 50;

/**
 * Keeps Abu's main window out of its own Computer Use captures on Windows
 * while ordinary screenshots, screen sharing and remote desktop still show it.
 *
 * Systems that can exclude a window from one capture session use that. On the
 * others the window is content-protected only while a capture is in flight.
 */
function createMainWindowCapture({
  platform = process.platform,
  readExclusionCapability,
  settle = delay,
  warn = console.warn,
}) {
  let sessionExclusionWindow = null;
  const activeCaptures = new WeakMap();

  async function prepare(win) {
    if (platform !== 'win32') return;
    let supported;
    try {
      supported = await readExclusionCapability();
    } catch (error) {
      warn('[screen-capture] Capability check failed; protecting the window during each capture', error);
      return;
    }
    if (supported) sessionExclusionWindow = win;
  }

  /** Runs `capture` with the helper arguments that keep `win` out of the frame. */
  async function run(win, capture) {
    if (platform !== 'win32' || !win) return capture({});
    if (sessionExclusionWindow === win) {
      return capture({
        excludedMainWindow: `0x${win.getNativeWindowHandle().readBigUInt64LE().toString(16)}`,
      });
    }
    const active = activeCaptures.get(win) ?? 0;
    if (active === 0) win.setContentProtection(true);
    activeCaptures.set(win, active + 1);
    try {
      await settle(CAPTURE_PROTECTION_SETTLE_MS);
      // The helper's running session may still hold a frame that shows the window.
      return await capture({ freshFrame: true });
    } finally {
      const remaining = activeCaptures.get(win) - 1;
      activeCaptures.set(win, remaining);
      if (remaining === 0 && !win.isDestroyed()) win.setContentProtection(false);
    }
  }

  return { prepare, run };
}

module.exports = { createMainWindowCapture, CAPTURE_PROTECTION_SETTLE_MS };
