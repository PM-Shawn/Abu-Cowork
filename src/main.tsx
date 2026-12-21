import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/index.css'
import { installAppearanceAttributes } from './styles/appearance'
import { installWindowMaterial } from './styles/windowMaterial'
import { followPageLanguage } from './i18n/pageLanguage'
import App from './App.tsx'
import { initializeAccountProtocol } from './core/account/runtime'
import { installDesktopGoalPorts } from '@/core/goal/desktopPorts'
import { installDesktopRunPorts } from '@/core/ports/desktopPorts'
import { installSchedulerDesktopPorts } from '@/core/scheduler/desktopPorts'
import { installDesktopTriggerPorts } from '@/core/trigger/desktopPorts'
import { ensureHandlersRegistered } from './core/agent/agentLoopRunner'
import { startProjectMigration } from './core/memdir/projectStartup'
import { hasElectronRawBodyInvoke } from './utils/electronHost'

// Dev-only: registers window.__abuLangfuseSpike() for the Phase A transport test.
if (import.meta.env.DEV) void import('./core/observability/langfuse')

// Accessibility appearance attributes must exist before the first paint (tokens.css reads them).
installAppearanceAttributes()
installWindowMaterial()
// <html lang> carries the interface language before React renders, and follows the setting.
followPageLanguage()
installDesktopGoalPorts()
installDesktopRunPorts()
installSchedulerDesktopPorts()
installDesktopTriggerPorts()

// Developer design preview (Cmd/Ctrl+Option/Alt+Shift+D). Compiled out unless the
// renderer was built with VITE_ABU_DESIGN_PREVIEW=1, which only electron:dev does.
if (import.meta.env.VITE_ABU_DESIGN_PREVIEW === '1') {
  void import('./components/design-preview/installDesignPreview').then((m) => { m.installDesignPreview(); });
}

if (hasElectronRawBodyInvoke()) {
  // A subagent can request project memory before the first main loop.
  ensureHandlersRegistered()
  void startProjectMigration()
}
void initializeAccountProtocol()

// Overlay scrollbar: show the thumb only while an element is actively scrolling,
// then fade out. Applies to EVERY scrollable element (not just those tagged
// .overlay-scroll) so no native scroll surface shows a persistent scrollbar —
// the thumb is transparent by default and revealed via the .is-scrolling class
// (see the ::-webkit-scrollbar rules in styles/index.css).
;(() => {
  const timers = new WeakMap<HTMLElement, number>();
  document.addEventListener('scroll', (e) => {
    const el = e.target as HTMLElement;
    // e.target is `document` for top-level scrolls — skip non-elements.
    if (!(el instanceof HTMLElement)) return;
    el.classList.add('is-scrolling');
    const prev = timers.get(el);
    if (prev) clearTimeout(prev);
    timers.set(el, window.setTimeout(() => {
      el.classList.remove('is-scrolling');
      timers.delete(el);
    }, 1000));
  }, true);
})();

// Signal to window.onerror in index.html that React is now mounted,
// so the fallback error page is no longer needed.
const root = createRoot(document.getElementById('root')!);
root.render(
  <StrictMode>
    <App />
  </StrictMode>,
);
(window as typeof window & { __abuRootMounted: boolean }).__abuRootMounted = true;
