'use strict';

// A second tool call must not issue another native close while the first one
// is still pending (including after the transport has stopped waiting).
const pending = new WeakMap();

/** The answer for a tab that stays open: the close did not complete, and the result says so. */
function tabRetained(reason) {
  return { success: false, status: 'requires_user_action', reason, message: `The tab was not closed (requires_user_action). ${reason}` };
}

function requestBrowserTabClose(contents, onClosed, { onRetained = () => {}, schedule = setTimeout, unschedule = clearTimeout } = {}) {
  if (pending.has(contents)) return pending.get(contents);
  let resolve;
  const result = new Promise((done) => { resolve = done; });
  pending.set(contents, result);
  let timer;
  let terminal = false;
  const cleanup = () => {
    terminal = true;
    if (timer !== undefined) unschedule(timer);
    contents.removeListener('destroyed', destroyed);
    contents.removeListener('will-prevent-unload', prevented);
    pending.delete(contents);
  };
  const destroyed = () => {
    cleanup();
    try { onClosed(); } catch (error) {
      console.warn('[browser] Closed tab cleanup failed:', error);
    }
    resolve({ status: 'closed' });
  };
  const prevented = () => {
    onRetained();
    // Electron's preventDefault here OVERRIDES the page's veto. Never call it.
    cleanup();
    resolve(tabRetained('The page prevented closing. Keep it open for the user.'));
  };
  contents.on('destroyed', destroyed);
  contents.on('will-prevent-unload', prevented);
  try {
    contents.close({ waitForBeforeUnload: true });
    if (!terminal) {
      // The tab has not closed when the call answers, and the page can still refuse: the close did not complete.
      timer = schedule(() => resolve({
        success: false, status: 'closing', reason: 'Closing is pending. Do not retry or force-close this page.',
        message: 'The tab has not closed yet (closing). Closing is pending. Do not retry or force-close this page.',
      }), 5000);
      timer?.unref?.();
    }
  } catch {
    onRetained();
    cleanup();
    resolve(tabRetained('The page could not be closed safely. Keep it open for the user.'));
  }
  return result;
}

module.exports = { requestBrowserTabClose, tabRetained, isBrowserTabClosing: (contents) => pending.has(contents) };
